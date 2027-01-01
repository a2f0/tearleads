/**
 * How to compare each field of `T`: "identical" for `===`, or a function for a
 * field that holds a structure. Every field has to be named, so adding one to
 * `T` fails to compile here instead of going unnoticed.
 */
type FieldComparisons<T> = {
  readonly [K in keyof T]-?:
    | "identical"
    | ((left: T[K], right: T[K]) => boolean);
};

/** Builds a check that two values of `T` hold the same in every field. */
export function sameFields<T extends object>(
  comparisons: FieldComparisons<T>,
): (left: T, right: T) => boolean {
  function sameField<K extends keyof T>(key: K, left: T, right: T): boolean {
    const comparison = comparisons[key];
    return comparison === "identical"
      ? left[key] === right[key]
      : comparison(left[key], right[key]);
  }
  return (left, right) => {
    for (const key in comparisons) {
      if (!sameField(key, left, right)) return false;
    }
    return true;
  };
}

/**
 * Whether two lists hold the same items in the same order, each pair compared
 * with `same`. A missing list matches only another that is missing the same way.
 */
export function sameItems<T extends string | object>(
  left: ReadonlyArray<T> | null | undefined,
  right: ReadonlyArray<T> | null | undefined,
  same: (left: T, right: T) => boolean = (a, b) => a === b,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index];
    return other !== undefined && same(item, other);
  });
}
