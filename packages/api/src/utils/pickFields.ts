/** Only the named fields of `value`, in that order, never what else it has. */
export function pickFields<Value extends object, Field extends keyof Value>(
  value: Value,
  fields: readonly Field[],
): Pick<Value, Field>;
export function pickFields(
  value: Readonly<Record<PropertyKey, unknown>>,
  fields: readonly PropertyKey[],
): object {
  const picked: Record<PropertyKey, unknown> = {};
  for (const field of fields) {
    picked[field] = value[field];
  }
  return picked;
}
