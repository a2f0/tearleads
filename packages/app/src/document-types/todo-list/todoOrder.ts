// Manual item order as fractional keys: each row carries a base-62 string
// that sorts between its neighbours, so moving or inserting an item rewrites
// only that item's key. The row list itself is a plain Loro list, and moving a
// row container there would mean deleting and re-inserting it, dropping any
// concurrent edit to the moved row. A key is one last-writer-wins cell, so a
// concurrent move and edit both survive.
//
// Keys are digit strings with no integer part and never end in the zero digit,
// so a key strictly between any two distinct keys always exists. Two peers
// inserting at the same place at once can produce equal keys; readers break
// the tie by row id and the next placement there rekeys the tied run.

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ZERO = "0";
const VALID_ORDER_KEY = /^[0-9A-Za-z]*[1-9A-Za-z]$/u;

export function isValidOrderKey(key: string): boolean {
  return VALID_ORDER_KEY.test(key);
}

/** A stored key usable for comparison; invalid keys sort first, as "". */
function normalizeOrderKey(key: string): string {
  return isValidOrderKey(key) ? key : "";
}

function digitValue(digit: string | undefined, fallback: number): number {
  return digit === undefined ? fallback : DIGITS.indexOf(digit);
}

// The shortest key strictly between `lower` ("" is below every key) and
// `upper` (null is above every key). Both must be valid or empty, and
// lower < upper.
function midpoint(lower: string, upper: string | null): string {
  if (upper !== null) {
    let shared = 0;
    while ((lower[shared] ?? ZERO) === upper[shared]) {
      shared += 1;
    }
    if (shared > 0) {
      return (
        upper.slice(0, shared) +
        midpoint(lower.slice(shared), upper.slice(shared))
      );
    }
  }

  const lowDigit = digitValue(lower[0], 0);
  const highDigit = upper === null ? DIGITS.length : digitValue(upper[0], 0);
  if (highDigit - lowDigit > 1) {
    return DIGITS[Math.round((lowDigit + highDigit) / 2)] ?? ZERO;
  }
  if (upper !== null && upper.length > 1) {
    return upper.slice(0, 1);
  }
  return (DIGITS[lowDigit] ?? ZERO) + midpoint(lower.slice(1), null);
}

// The shortest key strictly after `lower`, used for appends so a list grown at
// its end gains about one character per thirty items instead of per five.
function keyAfter(lower: string): string {
  for (let index = 0; index < lower.length; index += 1) {
    const digit = digitValue(lower[index], 0);
    if (digit < DIGITS.length - 1) {
      return lower.slice(0, index) + DIGITS[digit + 1];
    }
  }
  return midpoint(lower, null);
}

/**
 * A key strictly between two neighbours' keys. `lower` is null at the start
 * of the list and `upper` null at its end. Throws when the bounds are not
 * strictly ordered, which a caller avoids by rekeying a tied run.
 */
export function orderKeyBetween(
  lower: string | null,
  upper: string | null,
): string {
  const low = lower === null ? "" : normalizeOrderKey(lower);
  const high = upper === null ? null : normalizeOrderKey(upper);
  if (high !== null && (high.length === 0 || low >= high)) {
    throw new Error("Order keys must be strictly increasing.");
  }
  return high === null && low.length > 0 ? keyAfter(low) : midpoint(low, high);
}

export function compareOrderKeys(left: string, right: string): number {
  const leftKey = normalizeOrderKey(left);
  const rightKey = normalizeOrderKey(right);
  if (leftKey === rightKey) return 0;
  return leftKey < rightKey ? -1 : 1;
}

export interface OrderedSibling {
  readonly id: string;
  readonly order: string;
}

/**
 * The key writes that place `movingId` at `index` among `siblings` (already in
 * display order, the moving item excluded). Usually one write; when the
 * neighbours' keys tie (a concurrent insert, or keys that were never set) the
 * tied siblings after the insertion point are rekeyed too, in their current
 * order, so the result is strictly ordered again.
 */
export function planOrderPlacement(
  siblings: ReadonlyArray<OrderedSibling>,
  index: number,
  movingId: string,
): ReadonlyArray<{ readonly id: string; readonly order: string }> {
  const position = Math.max(0, Math.min(index, siblings.length));
  const lowerSibling = siblings[position - 1];
  const lower =
    lowerSibling === undefined ? null : normalizeOrderKey(lowerSibling.order);
  let end = position;
  while (end < siblings.length) {
    const key = normalizeOrderKey(siblings[end]?.order ?? "");
    if (lower === null ? key.length > 0 : key > lower) break;
    end += 1;
  }
  const upperSibling = siblings[end];
  const upper =
    upperSibling === undefined ? null : normalizeOrderKey(upperSibling.order);

  const writes: Array<{ id: string; order: string }> = [];
  let previous = lower;
  for (const id of [
    movingId,
    ...siblings.slice(position, end).map((sibling) => sibling.id),
  ]) {
    const order = orderKeyBetween(previous, upper);
    writes.push({ id, order });
    previous = order;
  }
  return writes;
}
