import {
  absorbSha256,
  finishSha256,
  SHA256_STREAM_START,
} from "../../primitives/hashClient";
import { bytesToHex } from "../../primitives/hex";
import type { PrincipalStateMemberEnvelope } from "../../principalState/principalStateTypes";
import { encodeArtifactJson } from "../core/artifactJson";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  ENVELOPE_FIELDS,
  HEAD_FIELDS,
  pickAuthority,
} from "./principalPolicyCrossing";
import type { PrincipalPolicyExternalAuthority } from "./principalPolicyExternalAuthorityTypes";
import { isObject, pick, pickFields } from "./principalPolicyStateCrossing";
import {
  nextChunk,
  parseStepResult,
  requireSummary,
  runPolicyStep,
  SMALL_RUN_COUNT,
  STEP_BOUND,
  sortByKey,
  weightOf,
  wellFormedUnique,
} from "./principalPolicyStreamCrossing";
import type { PrincipalPolicyMemberEnvelopes } from "./principalPolicyTypes";

/*
 * Bounded streaming helpers for principal-policy side artifacts: member
 * envelopes, payload ciphertexts, and external authorities.
 */

const TEXT_ENCODER = new TextEncoder();
const ENVELOPE_RUN_COUNT = 48;
const PAYLOAD_UTF16_SLICE = 65_536;

function pickEnvelope(envelope: PrincipalStateMemberEnvelope): unknown {
  return pick(envelope, ENVELOPE_FIELDS);
}

/** Stream member envelopes in bounded chunks through Rust into a detached summary. */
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
  let carry: Record<string, unknown> | undefined;
  while (rest.length > 0) {
    const chunk = nextChunk(rest, ENVELOPE_RUN_COUNT, (items, more) => ({
      kind: "member_envelopes",
      items,
      carry,
      more,
    }));
    const res = runPolicyStep(chunk.payload);
    if (res.summary && res.summary.refused !== undefined) {
      return { ...header, detachedEnvelopes: res.summary };
    }
    rest = rest.slice(chunk.items.length);
    if (!chunk.more) {
      return { ...header, detachedEnvelopes: requireSummary(res, "envelopes") };
    }
    carry = res.carry;
  }
  throw new Error("@tearleads/core did not finalize member envelopes stream");
}

/**
 * Stream UTF-8 SHA-256 of a payload ciphertext through `@tearleads/core`
 * `HashService` without growing WASM linear memory.
 */
export function streamPayloadCiphertextHash(ciphertext: string): string {
  let state = SHA256_STREAM_START;
  let offset = 0;
  try {
    while (offset < ciphertext.length) {
      let end = Math.min(ciphertext.length, offset + PAYLOAD_UTF16_SLICE);
      if (end < ciphertext.length) {
        const last = ciphertext.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) {
          end -= 1;
        }
      }
      const bytes = TEXT_ENCODER.encode(ciphertext.slice(offset, end));
      offset = end;
      if (offset >= ciphertext.length) {
        return bytesToHex(finishSha256(state, bytes));
      }
      const previous = state;
      state = absorbSha256(previous, bytes);
      if (previous !== SHA256_STREAM_START) previous.fill(0);
    }
    return bytesToHex(finishSha256(state, new Uint8Array(0)));
  } finally {
    if (state !== SHA256_STREAM_START) state.fill(0);
  }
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
    let chunk: ReturnType<typeof nextChunk>;
    try {
      chunk = nextChunk(rest, SMALL_RUN_COUNT, (projection) => ({
        kind: "external_authority",
        projection,
        querySigners: query,
      }));
    } catch {
      return { head, projection: null };
    }
    const { outcome } = principalKeyingClient.stepPrincipalPolicy({
      input: encodeArtifactJson(chunk.payload, STEP_BOUND),
      publicKeys: [],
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
 * inside any single policy RPC. Any malformed chunk leaves `projection: null`
 * on that state so Rust refuses it only when `ExternalAuthority::read` runs.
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
