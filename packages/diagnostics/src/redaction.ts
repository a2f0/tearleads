/** Replacement token for redacted secret material. */
export const REDACTED_VALUE = "[redacted]";

/** Shorter values are too likely to occur by chance to be worth redacting. */
const MIN_REDACTED_LENGTH = 8;

/** A malformed escape must not throw: redactors run before work starts. */
function decodedPassword(password: string): string {
  try {
    return decodeURIComponent(password);
  } catch {
    return password;
  }
}

/**
 * The forms of one secret to look for:
 * - trimmed without trailing slashes (the form a request to one of a URL's
 *   paths prints, such as Healthchecks `/start` and `/fail` pings),
 * - for a URL carrying credentials, its password (both raw and URI-decoded)
 *   and the credentialed URL without query/hash, since a driver may print
 *   either apart from the configured connection string,
 * - the JSON-escaped and URI-encoded form of each candidate, since logged
 *   objects are written as JSON and HTTP clients may encode credentials.
 */
export function secretForms(value: string | undefined): string[] {
  const trimmed = value?.trim().replace(/\/+$/u, "");
  if (!trimmed) return [];
  const forms = [trimmed];
  if (URL.canParse(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.password) {
      forms.push(parsed.password, decodedPassword(parsed.password));
      if (parsed.search || parsed.hash) {
        const withoutQueryOrHash = `${parsed.protocol}//${parsed.username}:${parsed.password}@${parsed.host}${parsed.pathname.replace(/\/+$/u, "")}`;
        forms.push(withoutQueryOrHash);
      }
    }
  }
  return [
    ...new Set(
      forms.flatMap((form) => [
        form,
        JSON.stringify(form).slice(1, -1),
        encodeURIComponent(form),
      ]),
    ),
  ].filter((form) => form.length >= MIN_REDACTED_LENGTH);
}

/**
 * Builds a pure string redactor that replaces every configured secret form
 * (longest first, so a secret containing another is replaced whole).
 */
export function createSecretRedactor(
  secrets: readonly (string | undefined)[],
): (text: string) => string {
  const forms = [...new Set(secrets.flatMap(secretForms))].sort(
    (left, right) => right.length - left.length,
  );
  if (forms.length === 0) return (text) => text;
  return (text: string): string => {
    let redacted = text;
    for (const secret of forms) {
      redacted = redacted.replaceAll(secret, REDACTED_VALUE);
    }
    return redacted;
  };
}
