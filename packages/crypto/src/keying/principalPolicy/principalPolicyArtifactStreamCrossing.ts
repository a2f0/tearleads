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
import type { PrincipalPolicyMemberEnvelopes } from "./principalPolicyTypes";

/*
 * Bounded streaming helpers for principal-policy side artifacts: member
 * envelopes, payload ciphertexts, and external authorities.
 */

const ENVELOPE_RUN_COUNT = 48;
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
