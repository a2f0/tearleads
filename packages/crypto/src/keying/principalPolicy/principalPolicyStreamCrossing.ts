import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { compareCanonicalStrings } from "../../primitives/canonicalOrdering";
import { ordered } from "../../principalState/principalCollectionKeying";
import { throwPrincipalPolicyValidationError } from "../../principalState/principalPolicyValidationError";
import { PRINCIPAL_STATE_BOUND } from "../../principalState/principalState";
import type {
  PrincipalContainerGrant,
  PrincipalProjectionMember,
} from "../../principalState/principalStateTypes";
import {
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import { MAX_INLINE_JSON_LENGTH } from "../core/canonicalPieces";
import { recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  artifactIfItFits,
  pickGrant,
  pickMember,
} from "./principalPolicyCrossing";
import {
  asCheckedSignature,
  type CrossSignature,
  crossState,
  isObject,
  pickFields,
  readOnce,
  UNSIGNED_STATE_FIELDS,
} from "./principalPolicyStateCrossing";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicySignedState,
  PrincipalPolicyStateChainEntry,
} from "./principalPolicyTypes";

/*
 * Bounded streaming helpers for principal-policy entries whose projections or
 * grants exceed a single 512 KiB keying request. All validation, canonical
 * ordering, and hashing execute inside `@tearleads/core` via
 * `StepPrincipalPolicy`, returning core-owned opaque carry and summary handles.
 */

const RUN_TEXT_BUDGET = 384 * 1024;
export const SMALL_RUN_COUNT = 2048;
const LEAF_BOUND = recordArtifactBound("principal history leaf");

export const STEP_BOUND = {
  maxLength: MAX_KEYING_ARTIFACT_JSON_LENGTH,
  refuseOversize: (): never =>
    throwPrincipalPolicyValidationError(
      "invalid_shape",
      "Principal policy artifact is larger than a keying request carries",
    ),
};

interface StepResult {
  readonly order?: readonly number[];
  readonly carry?: string;
  readonly summary?: string;
  readonly matchedAdmins?: readonly string[];
}

function parseNumberList(value: unknown): readonly number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: number[] = [];
  for (const item of value) {
    if (typeof item !== "number") return undefined;
    out.push(item);
  }
  return out;
}

function parseStringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    out.push(item);
  }
  return out;
}

export function parseStepResult(raw: string): StepResult {
  const parsed: unknown = JSON.parse(raw);
  if (!isObject(parsed)) {
    throw new Error("@tearleads/core returned non-object policy step result");
  }
  const { order, carry, summary, matchedAdmins } = parsed;
  const parsedOrder = parseNumberList(order);
  const parsedAdmins = parseStringList(matchedAdmins);
  return {
    ...(parsedOrder !== undefined ? { order: parsedOrder } : {}),
    ...(typeof carry === "string" ? { carry } : {}),
    ...(typeof summary === "string" ? { summary } : {}),
    ...(parsedAdmins !== undefined ? { matchedAdmins: parsedAdmins } : {}),
  };
}

export function runPolicyStep(payload: unknown): StepResult {
  const { outcome } = principalKeyingClient.stepPrincipalPolicy({
    input: encodeArtifactJson(payload, STEP_BOUND),
  });
  if (outcome.case !== "json") {
    return throwCoreRefusal(
      outcome.case === "refusal" ? outcome.value : undefined,
    );
  }
  return parseStepResult(outcome.value);
}

export function weightOf(item: unknown): number {
  if (!isObject(item)) return 8;
  let weight = 2;
  for (const [name, value] of Object.entries(item)) {
    weight += name.length + 4;
    weight += typeof value === "string" ? value.length + 2 : 24;
  }
  return weight;
}

export function sortByKey<T, P>(
  items: readonly T[],
  pickItem: (item: T) => P,
  keyOf: (item: P) => unknown,
): readonly {
  readonly item: P;
  readonly weight: number;
  readonly key: string;
}[] {
  const keyed = items.map((given) => {
    const item = pickItem(given);
    const rawKey = keyOf(item);
    return {
      item,
      weight: weightOf(item),
      key: typeof rawKey === "string" ? rawKey : "",
    };
  });
  keyed.sort((left, right) => compareCanonicalStrings(left.key, right.key));
  return keyed;
}

/**
 * How many of the leading entries one request takes: at most `maxCount`, and
 * at least one however long it is, with `textBudget` over all of them.
 */
export function chunkLimit(
  entries: readonly { readonly weight: number }[],
  maxCount: number,
  textBudget: number,
): number {
  let limit = 0;
  let weight = 0;
  while (limit < entries.length && limit < maxCount) {
    const entry = entries[limit];
    if (!entry) break;
    if (limit > 0 && weight + entry.weight > textBudget) break;
    weight += entry.weight;
    limit += 1;
  }
  return limit;
}

export function nextChunkOrNull<T>(
  rest: readonly { readonly item: T; readonly weight: number }[],
  maxCount: number,
  buildPayload: (items: readonly T[], more: boolean) => unknown,
): {
  readonly items: T[];
  readonly more: boolean;
  readonly payload: unknown;
} | null {
  for (
    let count = Math.max(1, chunkLimit(rest, maxCount, RUN_TEXT_BUDGET));
    count >= 1;
    count = Math.ceil(count / 2)
  ) {
    const items = rest.slice(0, count).map(({ item }) => item);
    const more = count < rest.length;
    const payload = buildPayload(items, more);
    if (artifactIfItFits(payload)) {
      return { items, more, payload };
    }
    if (count === 1) break;
  }
  return null;
}

export function nextChunk<T>(
  rest: readonly { readonly item: T; readonly weight: number }[],
  maxCount: number,
  buildPayload: (items: readonly T[], more: boolean) => unknown,
): { readonly items: T[]; readonly more: boolean; readonly payload: unknown } {
  return (
    nextChunkOrNull(rest, maxCount, buildPayload) ?? STEP_BOUND.refuseOversize()
  );
}

export function wellFormedUnique(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (
      typeof value === "string" &&
      value.isWellFormed() &&
      value.length <= MAX_INLINE_JSON_LENGTH
    ) {
      seen.add(value);
    }
  }
  return [...seen];
}

export function requireSummary(result: StepResult, label: string): string {
  if (!result.summary) {
    throw new Error(`@tearleads/core omitted ${label} summary handle`);
  }
  return result.summary;
}

/** Builds a normalized entry from an inline or detached streamed entry. */
export function orderedEntry(
  entry: Pick<
    StreamedPolicyEntry,
    "state" | "projection" | "grants" | "detached"
  >,
  order:
    | {
        readonly projection: readonly number[];
        readonly grants: readonly number[];
      }
    | undefined,
  lostMessage: string,
): NormalizedPrincipalPolicyStateChainEntry {
  if (!order || !entry.state) {
    throw new Error(lostMessage);
  }
  return {
    state: entry.state,
    projection: entry.detached
      ? [...entry.projection]
      : ordered(entry.projection, order.projection),
    grants: entry.detached
      ? [...entry.grants]
      : ordered(entry.grants, order.grants),
  };
}

function appendOrdered<T>(
  target: T[],
  items: readonly T[],
  order: readonly number[] | undefined,
): void {
  if (!order) return;
  for (const item of ordered(items, order)) target.push(item);
}

function streamOrderedCollection<T>(
  kind: "projection" | "grants",
  items: readonly T[],
  pickItem: (item: T) => T,
  keyOf: (item: T) => unknown,
  queryUserIds?: readonly string[],
): { readonly summary: string; readonly normalized: T[] } {
  const extra =
    kind === "projection" ? { queryUserIds: queryUserIds ?? [] } : {};
  if (!Array.isArray(items) || items.length === 0) {
    const res = runPolicyStep({ kind, items, ...extra, more: false });
    return { summary: requireSummary(res, kind), normalized: [] };
  }
  let rest = sortByKey(items, pickItem, keyOf);
  let carry: string | undefined;
  const normalized: T[] = [];
  while (rest.length > 0) {
    const chunk = nextChunk(rest, SMALL_RUN_COUNT, (chunkItems, more) => ({
      kind,
      items: chunkItems,
      ...(carry === undefined ? extra : {}),
      carry,
      more,
    }));
    const res = runPolicyStep(chunk.payload);
    appendOrdered(normalized, chunk.items, res.order);
    if (res.summary !== undefined) {
      return { summary: res.summary, normalized };
    }
    if (!res.order || !res.carry) {
      throw new Error(`@tearleads/core omitted ${kind} chunk order or carry`);
    }
    rest = rest.slice(chunk.items.length);
    carry = res.carry;
  }
  throw new Error(`@tearleads/core did not finalize ${kind} stream`);
}

function streamDetachedProjection(
  projection: readonly PrincipalProjectionMember[],
  queryUserIds: readonly unknown[] = [],
) {
  return streamOrderedCollection(
    "projection",
    projection,
    pickMember,
    (m) => (isObject(m) ? m.userId : ""),
    wellFormedUnique(queryUserIds),
  );
}

function streamDetachedGrants(grants: readonly PrincipalContainerGrant[]) {
  return streamOrderedCollection("grants", grants, pickGrant, (g) =>
    isObject(g) ? g.containerId : "",
  );
}

function smallHeader(state: PrincipalPolicySignedState): unknown {
  return {
    ...(typeof state.principalType === "string" &&
    state.principalType.length <= MAX_INLINE_JSON_LENGTH
      ? { principalType: state.principalType }
      : {}),
    ...(typeof state.principalId === "string" &&
    state.principalId.length <= MAX_INLINE_JSON_LENGTH
      ? { principalId: state.principalId }
      : {}),
    ...(typeof state.version === "number" ? { version: state.version } : {}),
  };
}

function crossStateForStream(
  state: PrincipalPolicySignedState,
  crossSignature: CrossSignature,
  enforceLeafBound: boolean,
): { readonly state: unknown; readonly stateOversize: boolean } {
  if (!isObject(state)) return { state, stateOversize: false };
  const stateHash =
    typeof state.stateHash === "string" && state.stateHash.length <= 128
      ? state.stateHash
      : "";
  const fast = crossState(state, crossSignature);
  if (fast && isObject(fast.crossed)) {
    return {
      state:
        stateHash === state.stateHash
          ? fast.crossed
          : { ...fast.crossed, stateHash },
      stateOversize: false,
    };
  }
  const fields = pickFields(state, UNSIGNED_STATE_FIELDS);
  const { externalAuthority } = fields;
  const unsigned: Record<string, unknown> = {
    ...fields,
    externalAuthority: isPlainObject(externalAuthority)
      ? readOnce(externalAuthority)
      : externalAuthority,
  };
  // Defer the 64 KiB principal-state bound into Rust so signer-key, authority,
  // and projection checks always precede state-size refusals.
  if (!artifactIfItFits(unsigned, PRINCIPAL_STATE_BOUND.maxLength)) {
    return { state: smallHeader(state), stateOversize: true };
  }
  const sig = crossSignature(state.signature);
  if (sig) {
    return {
      state: { ...unsigned, stateHash, signature: sig.crossed },
      stateOversize: false,
    };
  }
  if (enforceLeafBound) {
    const { principalType, principalId, version, keyEpoch, keyFingerprint } =
      unsigned;
    encodeArtifactJson(
      {
        principalType,
        principalId,
        version,
        keyEpoch,
        keyFingerprint,
        stateHash,
        signature: state.signature,
      },
      LEAF_BOUND,
    );
  }
  return {
    state: { ...unsigned, stateHash, signature: state.signature },
    stateOversize: false,
  };
}

/** A chain entry prepared for Rust, either inline or with detached handles. */
export interface StreamedPolicyEntry {
  readonly crossed: unknown;
  readonly state: PrincipalPolicySignedState | undefined;
  readonly projection: readonly PrincipalProjectionMember[];
  readonly grants: readonly PrincipalContainerGrant[];
  readonly detached: boolean;
}

/**
 * Stream a chain entry's projection and grants through Rust, returning a
 * compact detached entry that always fits any single policy RPC.
 */
export function streamDetachedEntry(
  entry: PrincipalPolicyStateChainEntry,
  options?: {
    readonly crossSignature?: CrossSignature;
    readonly queryUserIds?: readonly unknown[];
    readonly enforceLeafBound?: boolean;
    readonly detachedProjectionDiff?: string | undefined;
    readonly detachedGrantsDiff?: string | undefined;
  },
): StreamedPolicyEntry {
  if (!isObject(entry)) {
    return {
      crossed: entry,
      state: undefined,
      projection: [],
      grants: [],
      detached: false,
    };
  }
  const proj = streamDetachedProjection(
    entry.projection,
    options?.queryUserIds,
  );
  const { state, stateOversize } = crossStateForStream(
    entry.state,
    options?.crossSignature ?? asCheckedSignature,
    options?.enforceLeafBound ?? false,
  );
  const grants = streamDetachedGrants(entry.grants);
  return {
    crossed: {
      state,
      ...(stateOversize ? { stateOversize: true } : {}),
      detachedProjection: proj.summary,
      detachedGrants: grants.summary,
      ...(options?.detachedProjectionDiff === undefined
        ? {}
        : { detachedProjectionDiff: options.detachedProjectionDiff }),
      ...(options?.detachedGrantsDiff === undefined
        ? {}
        : { detachedGrantsDiff: options.detachedGrantsDiff }),
    },
    state: entry.state,
    projection: proj.normalized,
    grants: grants.normalized,
    detached: true,
  };
}
