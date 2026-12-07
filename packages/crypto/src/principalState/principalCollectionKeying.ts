import type { KeyingRefusal, PrincipalCollectionKind } from "@tearleads/core";
import {
  encodeArtifactJson,
  type KeyingArtifactBound,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../keying/core/artifactJson";
import { keyingRefusalToError } from "../keying/core/coreRefusal";
import { principalKeyingClient } from "../keying/core/principalKeyingClient";
import { compareCanonicalStrings } from "../primitives/canonicalOrdering";
import { bytesToHex } from "../primitives/hex";

/*
 * The collections a principal state commits to (members, member envelopes,
 * the projection, container grants) are normalized and hashed by
 * `@tearleads/core`.
 *
 * A collection has no size limit, and a keying request does. One that fits a
 * request crosses whole and the core orders it. A longer one crosses as runs:
 * this module orders the items by the key the core orders them by and hands
 * the core consecutive stretches of them. The core holds each run to that
 * order and refuses one that does not follow the run before it, so the order
 * is still the core's to decide.
 */

/** How one kind of collection crosses into the core. */
export interface PrincipalCollection<T> {
  readonly kind: PrincipalCollectionKind;
  /**
   * The most items one request carries. At this many, the JSON text of items
   * an honest client writes stays under `MAX_KEYING_ARTIFACT_JSON_LENGTH`.
   */
  readonly runLength: number;
  /** The fields of an item the core reads. */
  readonly pick: (item: T) => T;
  /** The key the core orders items by. */
  readonly key: (item: T) => string;
  /** Throws the refusal of a run whose items are too long for a request. */
  readonly refuseOversize: () => never;
  /** The error a refusal of the core is thrown as. */
  readonly refused?: (refusal: KeyingRefusal | undefined) => Error;
}

const SHA256_DIGEST_BYTES = 32;

function bound<T>(collection: PrincipalCollection<T>): KeyingArtifactBound {
  return {
    maxLength: MAX_KEYING_ARTIFACT_JSON_LENGTH,
    refuseOversize: collection.refuseOversize,
  };
}

/**
 * The most JSON text one run of a longer collection holds, in UTF-16 code
 * units, as `JSON.stringify` measures its items. It is under the bound of a
 * request by what the items' brackets, commas, and notes add.
 */
const RUN_TEXT_BUDGET = 384 * 1024;

/**
 * The items as the runs they cross in. A collection has at least one.
 *
 * A collection of more items than one request carries is ordered here by the
 * key the core orders it by. An item whose key is no string is ordered as if
 * its key were empty: the core refuses it when it reads it, and the order
 * stays a total one whatever a key holds.
 *
 * The core reads every item of a run before it compares any two, as the
 * TypeScript read a whole collection, but it reads one run at a time. So of
 * a collection that crosses as runs and holds both an item given twice and
 * an item that is refused, the refusal met in the earlier run is the answer.
 */
function runsOf<T>(
  collection: PrincipalCollection<T>,
  items: ReadonlyArray<T>,
): T[][] {
  const picked = items.map(collection.pick);
  if (picked.length <= collection.runLength) {
    return [picked];
  }
  const keyOf = (item: T): string => {
    const key: unknown = collection.key(item);
    return typeof key === "string" ? key : "";
  };
  const keyed = picked.map((item) => ({ item, key: keyOf(item) }));
  keyed.sort((left, right) => compareCanonicalStrings(left.key, right.key));
  const runs: T[][] = [];
  let run: T[] = [];
  let length = 0;
  for (const { item } of keyed) {
    // The text of an item `JSON.stringify` writes nothing for is `null`.
    const text = (JSON.stringify(item) ?? "null").length;
    if (
      run.length > 0 &&
      (run.length >= collection.runLength || length + text > RUN_TEXT_BUDGET)
    ) {
      runs.push(run);
      run = [];
      length = 0;
    }
    run.push(item);
    length += text;
  }
  runs.push(run);
  return runs;
}

/** The collection's root: SHA-256 of its normalized JSON text, in hex. */
export function principalCollectionRoot<T>(
  collection: PrincipalCollection<T>,
  items: ReadonlyArray<T>,
): string {
  const refused = collection.refused ?? keyingRefusalToError;
  const runs = runsOf(collection, items);
  let carry: { hashState: Uint8Array; lastKey: string } | undefined;
  for (const [index, run] of runs.entries()) {
    const more = index < runs.length - 1;
    const { outcome } = principalKeyingClient.principalCollectionRoot({
      kind: collection.kind,
      items: encodeArtifactJson(run, bound(collection)),
      carry,
      more,
    });
    if (outcome.case === "carry" && more) {
      carry = outcome.value;
      continue;
    }
    if (
      outcome.case === "digest" &&
      !more &&
      outcome.value.byteLength === SHA256_DIGEST_BYTES
    ) {
      return bytesToHex(outcome.value);
    }
    throw refused(outcome.case === "refusal" ? outcome.value : undefined);
  }
  throw refused(undefined);
}

/**
 * The items of `run` in the order the core answered with: `positions[i]` is
 * where the `i`th of them stood in the run. An answer that does not name
 * every item of the run once is a fault in the core.
 */
function ordered<T>(run: ReadonlyArray<T>, positions: readonly number[]): T[] {
  const taken = new Set<number>();
  const items: T[] = [];
  for (const position of positions) {
    const item = run[position];
    if (item === undefined || taken.has(position)) {
      break;
    }
    taken.add(position);
    items.push(item);
  }
  if (items.length !== run.length || positions.length !== run.length) {
    throw new Error(
      "@tearleads/core ordered a principal collection it was not given",
    );
  }
  return items;
}

/**
 * The collection in canonical order, each item with the fields its root
 * covers. The items are the ones that crossed: the core says only where each
 * stands.
 */
export function normalizePrincipalCollection<T>(
  collection: PrincipalCollection<T>,
  items: ReadonlyArray<T>,
): T[] {
  const refused = collection.refused ?? keyingRefusalToError;
  const normalized: T[] = [];
  let afterKey: string | undefined;
  for (const run of runsOf(collection, items)) {
    const { outcome } = principalKeyingClient.normalizePrincipalCollection({
      kind: collection.kind,
      items: encodeArtifactJson(run, bound(collection)),
      afterKey,
    });
    if (outcome.case !== "order") {
      throw refused(outcome.case === "refusal" ? outcome.value : undefined);
    }
    const inOrder = ordered(run, outcome.value.positions);
    for (const item of inOrder) {
      normalized.push(item);
    }
    // The core accepted the run, so its last item's key is a string.
    const last = inOrder.at(-1);
    afterKey = last === undefined ? afterKey : collection.key(last);
  }
  return normalized;
}
