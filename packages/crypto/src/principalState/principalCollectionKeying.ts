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
import { throwPrincipalPolicyValidationError } from "./principalPolicyValidationError";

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
interface PrincipalCollection<T> {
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

/** Refuses a run of `what`, which names the collection and its verb. */
export const refusesOversize = (what: string) => (): never =>
  throwPrincipalPolicyValidationError(
    "invalid_shape",
    `${what} larger than a keying request carries`,
  );

const SHA256_DIGEST_BYTES = 32;

function bound<T>(collection: PrincipalCollection<T>): KeyingArtifactBound {
  return {
    maxLength: MAX_KEYING_ARTIFACT_JSON_LENGTH,
    refuseOversize: collection.refuseOversize,
  };
}

/**
 * The most text one run holds, in UTF-16 code units, as `weightOf` measures
 * its items. It is under the bound of a request by what escaping and notes
 * can add to an honest item.
 */
const RUN_TEXT_BUDGET = 384 * 1024;

/**
 * About how long the JSON text of a picked item is: its property names, its
 * strings, and room for anything else. It reads no more of a value than its
 * type, so it does not throw on a value JSON cannot say; the artifact's own
 * scan refuses a run that turns out longer than a request carries.
 */
function weightOf(item: unknown): number {
  if (typeof item !== "object" || item === null) {
    return 8;
  }
  let weight = 2;
  for (const [name, value] of Object.entries(item)) {
    weight += name.length + 4;
    weight += typeof value === "string" ? value.length + 2 : 24;
  }
  return weight;
}

/**
 * The items as the runs they cross in. A collection has at least one.
 *
 * A collection that fits one request crosses whole and the core orders it.
 * A longer one, by its count or by its text, is ordered here by the key the
 * core orders it by. An item whose key is no string is ordered as if its key
 * were empty: the core refuses it when it reads it, and the order stays a
 * total one whatever a key holds.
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
  const weighed = items.map((given) => {
    const item = collection.pick(given);
    return { item, weight: weightOf(item) };
  });
  const text = weighed.reduce((sum, { weight }) => sum + weight, 0);
  if (weighed.length <= collection.runLength && text <= RUN_TEXT_BUDGET) {
    return [weighed.map(({ item }) => item)];
  }
  const keyOf = (item: T): string => {
    const key: unknown = collection.key(item);
    return typeof key === "string" ? key : "";
  };
  const keyed = weighed.map((entry) => ({ ...entry, key: keyOf(entry.item) }));
  keyed.sort((left, right) => compareCanonicalStrings(left.key, right.key));
  const runs: T[][] = [];
  let run: T[] = [];
  let length = 0;
  for (const { item, weight } of keyed) {
    if (
      run.length > 0 &&
      (run.length >= collection.runLength || length + weight > RUN_TEXT_BUDGET)
    ) {
      runs.push(run);
      run = [];
      length = 0;
    }
    run.push(item);
    length += weight;
  }
  runs.push(run);
  return runs;
}

/** What one kind of collection is asked for: its canonical order, and its root. */
export function principalCollection<T>(collection: PrincipalCollection<T>) {
  return {
    normalize: (items: ReadonlyArray<T>): T[] =>
      normalizePrincipalCollection(collection, items),
    root: async (items: ReadonlyArray<T>): Promise<string> =>
      principalCollectionRoot(collection, items),
  };
}

/** The collection's root: SHA-256 of its normalized JSON text, in hex. */
function principalCollectionRoot<T>(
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
export function ordered<T>(
  run: ReadonlyArray<T>,
  positions: readonly number[],
): T[] {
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
function normalizePrincipalCollection<T>(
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
