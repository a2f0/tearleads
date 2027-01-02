/** Reads one field of a parsed wire record, whatever it holds. */
export function readField(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

/** A field's text, or null if it is missing, empty or not text. */
export function readStr(
  obj: Record<string, unknown>,
  key: string,
): string | null {
  const val = obj[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}

/** A field's whole number, or null if it is anything else. */
export function readNum(
  obj: Record<string, unknown>,
  key: string,
): number | null {
  const val = obj[key];
  return typeof val === "number" && Number.isSafeInteger(val) ? val : null;
}
