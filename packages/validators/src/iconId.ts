// A stored icon reference: `<namespace>:<name>`, both lowercase kebab-case
// segments, as in `phosphor:rocket-launch`. The namespace names the icon pack
// that draws it, so icons from different packs coexist in stored data; the
// app reserves a namespace for icons that follow its active icon theme. This
// module owns only the shape that persistence accepts, not what any namespace
// means.

const MAX_ICON_ID_LENGTH = 96;
const ICON_ID_PATTERN =
  /^([a-z0-9]+(?:-[a-z0-9]+)*):([a-z0-9]+(?:-[a-z0-9]+)*)$/u;

export interface ParsedIconId {
  readonly name: string;
  readonly namespace: string;
}

/** Trims and lowercases a candidate icon id; null unless it is well formed. */
export function normalizeIconId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return normalized.length <= MAX_ICON_ID_LENGTH &&
    ICON_ID_PATTERN.test(normalized)
    ? normalized
    : null;
}

/** Splits a well-formed icon id into its namespace and name. */
export function parseIconId(value: unknown): ParsedIconId | null {
  const normalized = normalizeIconId(value);
  const match = normalized ? ICON_ID_PATTERN.exec(normalized) : null;
  const namespace = match?.[1];
  const name = match?.[2];
  return namespace && name ? { name, namespace } : null;
}

export function formatIconId(namespace: string, name: string): string {
  return `${namespace}:${name}`;
}
