import { DocumentValueKind } from "@tearleads/core";
import { validateDocumentValueWithRust } from "../../utils/rustDocumentProjector";
import {
  getRustDocumentProjectorClient,
  unwrapRustViewModelInvalidArgument,
} from "../../utils/rustViewModels";

// Manual item order as fractional base-62 keys backed by `tearleads-viewmodels`:
// each row carries a base-62 string that sorts between its neighbours, so
// moving or inserting an item rewrites only that item's key.

export function isValidOrderKey(key: string): boolean {
  return validateDocumentValueWithRust(DocumentValueKind.ORDER_KEY, key).valid;
}

/** A stored key usable for comparison; invalid keys sort first, as "". */
function normalizeOrderKey(key: string): string {
  return isValidOrderKey(key) ? key : "";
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
  return unwrapRustViewModelInvalidArgument(
    () =>
      getRustDocumentProjectorClient().orderKeyBetween({
        lower: lower ?? undefined,
        upper: upper ?? undefined,
      }).key,
  );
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
  const response = unwrapRustViewModelInvalidArgument(() =>
    getRustDocumentProjectorClient().planOrderPlacement({
      index,
      movingId,
      siblings: siblings.map((sibling) => ({
        id: sibling.id,
        order: sibling.order,
      })),
    }),
  );
  return response.writes.map((write) => ({ id: write.id, order: write.order }));
}
