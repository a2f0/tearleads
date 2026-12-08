import { bytesToBase64 } from "@tearleads/encoding";
import { compareCanonicalStrings } from "../../primitives/canonicalOrdering";
import type {
  PrincipalContainerGrant,
  PrincipalProjectionMember,
  PrincipalStateMemberEnvelope,
} from "../../principalState/principalStateTypes";
import { encodeArtifactJson } from "../core/artifactJson";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  artifactIfItFits,
  bytesOf,
  ENVELOPE_FIELDS,
  HEAD_FIELDS,
  pickAuthority,
  pickGrant,
  pickMember,
} from "./principalPolicyCrossing";
import type { PrincipalPolicyExternalAuthority } from "./principalPolicyExternalAuthorityTypes";
import { isObject, pick, pickFields } from "./principalPolicyStateCrossing";
import {
  nextChunk,
  nextChunkOrNull,
  parseStepResult,
  requireSummary,
  runPolicyStep,
  SMALL_RUN_COUNT,
  STEP_BOUND,
  sortByKey,
  weightOf,
  wellFormedUnique,
} from "./principalPolicyStreamCrossing";
import type {
  PrincipalPolicyMemberEnvelopes,
  PrincipalPolicySignerPublicKey,
} from "./principalPolicyTypes";

/*
 * Bounded streaming helpers for principal-policy side artifacts: member
 * envelopes, payload ciphertexts, external authorities, transition diffs,
 * and detached signer key sets.
 */

const ENVELOPE_RUN_COUNT = 48;
const SIGNER_KEY_RUN_COUNT = 64;
const DIFF_TEXT_BUDGET = 320 * 1024;
// Worst-case JSON escaping expands one UTF-16 code unit to 6 bytes (48k * 6 < 512 KiB).
const PAYLOAD_UTF16_SLICE = 48_000;

function pickEnvelope(envelope: PrincipalStateMemberEnvelope): unknown {
  return pick(envelope, ENVELOPE_FIELDS);
}

/** Stream member envelopes in bounded chunks through Rust into a detached handle. */
export function streamDetachedMemberEnvelopes(
  memberEnvelopes: PrincipalPolicyMemberEnvelopes | undefined,
): unknown {
  if (!isObject(memberEnvelopes)) return memberEnvelopes;
  const header = pickFields(memberEnvelopes, [
    "principalType",
    "principalId",
    "stateHash",
    "epoch",
  ]);
  const { envelopes } = memberEnvelopes;
  if (!Array.isArray(envelopes) || envelopes.length === 0) {
    const res = runPolicyStep({
      kind: "member_envelopes",
      items: envelopes,
      more: false,
    });
    return { ...header, detachedEnvelopes: requireSummary(res, "envelopes") };
  }
  let rest = sortByKey(envelopes, pickEnvelope, (e) => {
    if (!isObject(e)) return "";
    const { userId } = e;
    return userId;
  });
  let carry: string | undefined;
  while (rest.length > 0) {
    const chunk = nextChunk(rest, ENVELOPE_RUN_COUNT, (items, more) => ({
      kind: "member_envelopes",
      items,
      carry,
      more,
    }));
    const res = runPolicyStep(chunk.payload);
    if (res.summary !== undefined) {
      return { ...header, detachedEnvelopes: res.summary };
    }
    if (!res.carry) {
      throw new Error("@tearleads/core omitted member envelopes carry handle");
    }
    rest = rest.slice(chunk.items.length);
    carry = res.carry;
  }
  throw new Error("@tearleads/core did not finalize member envelopes stream");
}

/**
 * Stream UTF-8 SHA-256 of a payload ciphertext through `StepPrincipalPolicy`
 * (`kind: "payload"`), returning a core-authenticated detached handle.
 */
export function streamPayloadCiphertextHash(ciphertext: string): string {
  if (ciphertext.length === 0) {
    const res = runPolicyStep({ kind: "payload", text: "", more: false });
    return requireSummary(res, "payload");
  }
  let offset = 0;
  let carry: string | undefined;
  while (offset < ciphertext.length) {
    let end = Math.min(ciphertext.length, offset + PAYLOAD_UTF16_SLICE);
    if (end < ciphertext.length) {
      const last = ciphertext.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        end -= 1;
      }
    }
    const slice = ciphertext.slice(offset, end);
    offset = end;
    const more = offset < ciphertext.length;
    const res = runPolicyStep({
      kind: "payload",
      text: slice.isWellFormed() ? slice : slice.toWellFormed(),
      carry,
      more,
    });
    if (!more) {
      return requireSummary(res, "payload");
    }
    if (!res.carry) {
      throw new Error("@tearleads/core omitted payload carry handle");
    }
    carry = res.carry;
  }
  throw new Error("@tearleads/core did not finalize payload stream");
}

function compactAuthorityState(
  state: unknown,
  query: readonly string[],
): unknown {
  if (!isObject(state)) return state;
  const { head: rawHead, projection: rawProjection } = state;
  const head = pick(rawHead, HEAD_FIELDS);
  if (!Array.isArray(rawProjection)) {
    return { head, projection: null };
  }
  const matchedAdmins = new Set<string>();
  let rest = rawProjection.map((member) => {
    const picked = pick(member, ["userId", "role"]);
    return { item: picked, weight: weightOf(picked) };
  });
  while (rest.length > 0) {
    const chunk = nextChunkOrNull(rest, SMALL_RUN_COUNT, (projection) => ({
      kind: "external_authority",
      projection,
      querySigners: query,
    }));
    if (!chunk) {
      return { head, projection: null };
    }
    const { outcome } = principalKeyingClient.stepPrincipalPolicy({
      input: encodeArtifactJson(chunk.payload, STEP_BOUND),
    });
    if (outcome.case !== "json") {
      return { head, projection: null };
    }
    const parsed = parseStepResult(outcome.value);
    for (const userId of parsed.matchedAdmins ?? []) {
      matchedAdmins.add(userId);
    }
    rest = rest.slice(chunk.items.length);
  }
  return {
    head,
    projection: [...matchedAdmins].map((userId) => ({ userId, role: "admin" })),
  };
}

/**
 * Validate every projection member of an external authority in bounded Rust
 * chunks and retain only the queried admins per state so the authority fits
 * inside any single policy RPC. Any malformed or oversized chunk leaves
 * `projection: null` on that state so Rust refuses it only when
 * `ExternalAuthority::read` runs.
 */
export function compactExternalAuthorityInCore(
  authority: PrincipalPolicyExternalAuthority | undefined,
  querySigners: readonly unknown[],
): unknown {
  if (!isObject(authority)) return pickAuthority(authority);
  if (!Array.isArray(authority.states)) {
    return {
      currentHead: pick(authority.currentHead, HEAD_FIELDS),
      states: null,
    };
  }
  const query = wellFormedUnique(querySigners);
  return {
    currentHead: pick(authority.currentHead, HEAD_FIELDS),
    states: authority.states.map((state) =>
      compactAuthorityState(state, query),
    ),
  };
}

interface TaggedDiffItem<T> {
  readonly side: 0 | 1;
  readonly item: T;
  readonly key: string;
  readonly weight: number;
}

function diffChunkLimit<T>(merged: readonly TaggedDiffItem<T>[]): number {
  let limit = 0;
  let weight = 0;
  while (limit < merged.length && limit < SMALL_RUN_COUNT) {
    const entry = merged[limit];
    if (!entry) break;
    if (limit > 0 && weight + entry.weight > DIFF_TEXT_BUDGET) break;
    weight += entry.weight;
    limit += 1;
  }
  return limit;
}

function alignDiffCount<T>(
  merged: readonly TaggedDiffItem<T>[],
  count: number,
  minCount: number,
): number {
  if (count >= merged.length) return count;
  const nextKey = merged[count]?.key;
  let aligned = count;
  while (aligned > 0 && merged[aligned - 1]?.key === nextKey) {
    aligned -= 1;
  }
  return aligned === 0 ? Math.min(minCount, merged.length) : aligned;
}

function splitDiffSides<T>(slice: readonly TaggedDiffItem<T>[]): {
  readonly prev: T[];
  readonly curr: T[];
} {
  const prev: T[] = [];
  const curr: T[] = [];
  for (const entry of slice) {
    if (entry.side === 0) prev.push(entry.item);
    else curr.push(entry.item);
  }
  return { prev, curr };
}

function nextDiffPayload<T>(
  kind: "projection_diff" | "grants_diff",
  merged: readonly TaggedDiffItem<T>[],
  carry: string | undefined,
): { readonly count: number; readonly payload: unknown } {
  // Never split a matching prev/curr key pair across chunks.
  const minCount =
    merged.length >= 2 && merged[0]?.key === merged[1]?.key ? 2 : 1;
  let count = Math.max(minCount, diffChunkLimit(merged));
  while (count >= minCount) {
    const aligned = alignDiffCount(merged, count, minCount);
    const { prev, curr } = splitDiffSides(merged.slice(0, aligned));
    const payload = {
      kind,
      prev,
      curr,
      carry,
      more: aligned < merged.length,
    };
    if (artifactIfItFits(payload)) {
      return { count: aligned, payload };
    }
    if (count === minCount) break;
    count = Math.max(minCount, Math.floor(count / 2));
  }
  return STEP_BOUND.refuseOversize();
}

function streamOrderedDiff<T>(
  kind: "projection_diff" | "grants_diff",
  prevItems: readonly T[],
  currItems: readonly T[],
  pickItem: (item: T) => T,
  keyOf: (item: T) => unknown,
): string {
  if (
    !Array.isArray(prevItems) ||
    !Array.isArray(currItems) ||
    (prevItems.length === 0 && currItems.length === 0)
  ) {
    const res = runPolicyStep({
      kind,
      prev: Array.isArray(prevItems) ? [] : prevItems,
      curr: Array.isArray(currItems) ? [] : currItems,
      more: false,
    });
    return requireSummary(res, kind);
  }
  const prevSorted = sortByKey(prevItems, pickItem, keyOf);
  const currSorted = sortByKey(currItems, pickItem, keyOf);
  const merged: TaggedDiffItem<T>[] = [
    ...prevSorted.map((entry) => ({ side: 0 as const, ...entry })),
    ...currSorted.map((entry) => ({ side: 1 as const, ...entry })),
  ];
  merged.sort(
    (left, right) =>
      compareCanonicalStrings(left.key, right.key) || left.side - right.side,
  );
  let rest: readonly TaggedDiffItem<T>[] = merged;
  let carry: string | undefined;
  while (rest.length > 0) {
    const step = nextDiffPayload(kind, rest, carry);
    const res = runPolicyStep(step.payload);
    if (res.summary !== undefined) {
      return res.summary;
    }
    if (!res.carry) {
      throw new Error(`@tearleads/core omitted ${kind} carry handle`);
    }
    rest = rest.slice(step.count);
    carry = res.carry;
  }
  throw new Error(`@tearleads/core did not finalize ${kind} stream`);
}

/** Stream a canonical merge-join projection transition diff in Rust. */
export function streamDetachedProjectionDiff(
  prev: readonly PrincipalProjectionMember[],
  curr: readonly PrincipalProjectionMember[],
): string {
  return streamOrderedDiff("projection_diff", prev, curr, pickMember, (m) =>
    isObject(m) ? m.userId : "",
  );
}

/** Stream a canonical merge-join grants transition diff in Rust. */
export function streamDetachedGrantsDiff(
  prev: readonly PrincipalContainerGrant[],
  curr: readonly PrincipalContainerGrant[],
): string {
  return streamOrderedDiff("grants_diff", prev, curr, pickGrant, (g) =>
    isObject(g) ? g.containerId : "",
  );
}

/** Stream signer public keys into a core-owned detached handle. */
export function streamDetachedSignerKeys(
  signerPublicKeys: readonly PrincipalPolicySignerPublicKey[],
): string {
  if (!Array.isArray(signerPublicKeys) || signerPublicKeys.length === 0) {
    const res = runPolicyStep({
      kind: "signer_keys",
      items: signerPublicKeys,
      more: false,
    });
    return requireSummary(res, "signer keys");
  }
  const prepared: { readonly item: unknown; readonly weight: number }[] = [];
  for (let index = 0; index < signerPublicKeys.length; index += 1) {
    const signer = signerPublicKeys[index];
    if (!isObject(signer)) {
      prepared.push({ item: signer, weight: 8 });
      continue;
    }
    const { signingPublicKey } = signer;
    const keyBytes = bytesOf(signingPublicKey);
    const publicKeyBase64 =
      keyBytes.byteLength > 0 ? bytesToBase64(keyBytes) : "";
    const item = {
      ...pickFields(signer, ["userId", "signingKeyFingerprint"]),
      publicKeyBase64,
    };
    prepared.push({ item, weight: weightOf(item) });
  }
  let rest: readonly { readonly item: unknown; readonly weight: number }[] =
    prepared;
  let carry: string | undefined;
  while (rest.length > 0) {
    const chunk = nextChunk(rest, SIGNER_KEY_RUN_COUNT, (items, more) => ({
      kind: "signer_keys",
      items,
      carry,
      more,
    }));
    const res = runPolicyStep(chunk.payload);
    if (res.summary !== undefined) {
      return res.summary;
    }
    if (!res.carry) {
      throw new Error("@tearleads/core omitted signer keys carry handle");
    }
    rest = rest.slice(chunk.items.length);
    carry = res.carry;
  }
  throw new Error("@tearleads/core did not finalize signer keys stream");
}
