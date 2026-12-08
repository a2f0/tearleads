import { encodeIfItFits, listArtifactBound } from "../access/accessWire";
import { type ArtifactJson, encodeArtifactJson } from "../core/artifactJson";
import { recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyAuthorization,
} from "./principalPolicyTypes";

/*
 * Projects verified principal policies into compact wire shapes for
 * `@tearleads/core` and provides streamed Rust RPC fallbacks when a policy
 * collection or member projection is too large to cross inline with a
 * container, KEK, document, or write-header verification.
 *
 * No policy reference comparison or membership lookup happens in TypeScript:
 * both the inline directory and the streamed fallback delegate every match
 * and membership check to `keying/principal/policy/reference.rs`.
 */

const REFS_BOUND = listArtifactBound("principal policy references");
const ENTRIES_BOUND = listArtifactBound("principal policy reference entries");
const MEMBERS_BOUND = listArtifactBound("principal policy member ids");
const USER_BOUND = recordArtifactBound("principal policy member user");

const MAX_REFERENCE_HEADS_PER_CHUNK = 1_000;
const MAX_MEMBER_IDS_PER_CHUNK = 4_000;

/** Six-field head extracted from a verified principal policy's current state. */
function currentHeadOf(policy: PrincipalPolicyAuthorization): unknown {
  return {
    principalType: policy?.principalType,
    principalId: policy?.principalId,
    version: policy?.version,
    keyEpoch: policy?.keyEpoch,
    stateHash: policy?.stateHash,
    keyFingerprint: policy?.state?.keyFingerprint,
  };
}

/** Six-field head extracted from a verified principal policy history entry. */
function entryHeadOf(entry: NormalizedPrincipalPolicyStateChainEntry): unknown {
  const state = entry?.state;
  return {
    principalType: state?.principalType,
    principalId: state?.principalId,
    version: state?.version,
    keyEpoch: state?.keyEpoch,
    stateHash: state?.stateHash,
    keyFingerprint: state?.keyFingerprint,
  };
}

function policyHistoryOf(
  policy: PrincipalPolicyAuthorization,
): readonly NormalizedPrincipalPolicyStateChainEntry[] {
  if (!policy || typeof policy !== "object") return [];
  const history =
    "retainedHistory" in policy ? policy.retainedHistory : policy.history;
  return Array.isArray(history) ? history : [];
}

function projectionUserIds(
  projection: PrincipalPolicyAuthorization["projection"] | undefined,
): readonly unknown[] {
  return Array.isArray(projection)
    ? projection.map((member) => member?.userId)
    : [];
}

/**
 * Stripped policy heads (`[{ current, history }]`) for reference-only checks
 * (container KEK target derivation and state verification).
 */
export function principalPolicyHeadsEvidence(
  policies: readonly PrincipalPolicyAuthorization[],
): readonly unknown[] | undefined {
  if (policies.length === 0) return undefined;
  return policies.map((policy) => ({
    current: currentHeadOf(policy),
    history: policyHistoryOf(policy).map(entryHeadOf),
  }));
}

/**
 * Stripped policy directory (`{ membershipAt, policies }`) for container,
 * document, and write-header membership checks. When `membershipAt` is
 * `"current"`, historical entries omit member lists and carry only heads.
 */
export function principalPolicyDirectoryEvidence(
  policies: readonly PrincipalPolicyAuthorization[],
  membershipAt: "current" | "referenced",
): Readonly<Record<string, unknown>> | undefined {
  if (policies.length === 0) return undefined;
  const mode = membershipAt === "referenced" ? "referenced" : "current";
  return {
    membershipAt: mode,
    policies: policies.map((policy) => ({
      current: currentHeadOf(policy),
      currentMembers: projectionUserIds(policy?.projection),
      history:
        mode === "referenced"
          ? policyHistoryOf(policy).map((entry) => ({
              head: entryHeadOf(entry),
              members: projectionUserIds(entry?.projection),
            }))
          : policyHistoryOf(policy).map(entryHeadOf),
    })),
  };
}

function splitFitting<Item>(
  items: readonly Item[],
  maxChunk: number,
): (readonly Item[])[] {
  const result: (readonly Item[])[] = [];
  const pushFitting = (slice: readonly Item[]): void => {
    if (slice.length === 0) return;
    if (slice.length === 1 || encodeIfItFits(slice) !== null) {
      result.push(slice);
      return;
    }
    const middle = Math.ceil(slice.length / 2);
    pushFitting(slice.slice(0, middle));
    pushFitting(slice.slice(middle));
  };
  for (let offset = 0; offset < items.length; offset += maxChunk) {
    pushFitting(items.slice(offset, offset + maxChunk));
  }
  return result;
}

interface PolicyEntryMatch {
  readonly policyIndex: number;
  readonly isCurrent: boolean;
  readonly historyIndex: number;
}

function matchReferencesAgainstChunk(
  references: readonly unknown[],
  unresolvedIndices: number[],
  resolved: (PolicyEntryMatch | undefined)[],
  entriesChunk: readonly unknown[],
): number[] {
  const entriesArtifact = encodeArtifactJson(entriesChunk, ENTRIES_BOUND);
  const nextUnresolved: number[] = [];
  const refBatches = splitFitting(
    unresolvedIndices.map((index) => ({
      index,
      reference: references[index],
    })),
    MAX_REFERENCE_HEADS_PER_CHUNK,
  );
  for (const batch of refBatches) {
    const refsArtifact = encodeArtifactJson(
      batch.map((item) => item.reference),
      REFS_BOUND,
    );
    const response = principalKeyingClient.resolvePrincipalPolicyReferences({
      references: refsArtifact,
      entries: entriesArtifact,
    });
    if (response.refusal) {
      throwCoreRefusal(response.refusal);
    }
    for (let position = 0; position < batch.length; position += 1) {
      const item = batch[position];
      const match = response.matches[position];
      if (!item) continue;
      if (match?.matched) {
        resolved[item.index] = {
          policyIndex: match.policyIndex,
          isCurrent: match.isCurrent,
          historyIndex: match.historyIndex,
        };
      } else {
        nextUnresolved.push(item.index);
      }
    }
  }
  return nextUnresolved;
}

/**
 * Matches cited `references` against `policies` via streamed Rust RPC calls
 * (`ResolvePrincipalPolicyReferences`), preserving first-matching-policy and
 * current-before-history precedence.
 */
function resolvePrincipalPolicyReferencesInCore(
  references: readonly unknown[],
  policies: readonly PrincipalPolicyAuthorization[],
): (PolicyEntryMatch | undefined)[] {
  const resolved: (PolicyEntryMatch | undefined)[] = new Array(
    references.length,
  ).fill(undefined);
  if (references.length === 0 || policies.length === 0) {
    return resolved;
  }
  let unresolvedIndices = references.map((_, index) => index);
  const allEntries: unknown[] = [];
  for (let policyIndex = 0; policyIndex < policies.length; policyIndex += 1) {
    const policy = policies[policyIndex];
    if (!policy) continue;
    allEntries.push([policyIndex, true, 0, currentHeadOf(policy)]);
    const history = policyHistoryOf(policy);
    for (
      let historyIndex = 0;
      historyIndex < history.length;
      historyIndex += 1
    ) {
      const entry = history[historyIndex];
      if (!entry) continue;
      allEntries.push([policyIndex, false, historyIndex, entryHeadOf(entry)]);
    }
  }
  for (const chunk of splitFitting(allEntries, MAX_REFERENCE_HEADS_PER_CHUNK)) {
    if (unresolvedIndices.length === 0) break;
    unresolvedIndices = matchReferencesAgainstChunk(
      references,
      unresolvedIndices,
      resolved,
      chunk,
    );
  }
  return resolved;
}

function checkPrincipalPolicyMemberInCore(
  memberUserIds: readonly unknown[],
  userArtifact: ArtifactJson,
): boolean {
  if (memberUserIds.length === 0) return false;
  for (const chunk of splitFitting(memberUserIds, MAX_MEMBER_IDS_PER_CHUNK)) {
    const response = principalKeyingClient.checkPrincipalPolicyMember({
      memberUserIds: encodeArtifactJson(chunk, MEMBERS_BOUND),
      userId: userArtifact,
    });
    if (response.refusal) {
      throwCoreRefusal(response.refusal);
    }
    if (response.isMember) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves whether each cited reference matches any verified policy via
 * streamed Rust RPCs (`ResolvePrincipalPolicyReferences`).
 */
export function resolveReferencedPrincipalMatchesInCore(
  references: readonly unknown[],
  policies: readonly PrincipalPolicyAuthorization[],
): boolean[] {
  return resolvePrincipalPolicyReferencesInCore(references, policies).map(
    (match) => match !== undefined,
  );
}

/**
 * Resolves whether `userId` is a member of each cited reference via streamed
 * Rust RPCs (`ResolvePrincipalPolicyReferences` + `CheckPrincipalPolicyMember`).
 */
export function resolveReferencedPrincipalMembersInCore(
  references: readonly unknown[],
  question: {
    readonly membershipAt: "current" | "referenced";
    readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
    readonly userId: unknown;
  },
): boolean[] {
  const { membershipAt, principalPolicies, userId } = question;
  if (references.length === 0 || principalPolicies.length === 0) {
    return references.map(() => false);
  }
  const matches = resolvePrincipalPolicyReferencesInCore(
    references,
    principalPolicies,
  );
  const userArtifact = encodeArtifactJson(userId, USER_BOUND);
  const membershipCache = new Map<string, boolean>();
  return matches.map((match) => {
    if (!match) return false;
    const policy = principalPolicies[match.policyIndex];
    if (!policy) return false;
    const useCurrent = membershipAt !== "referenced" || match.isCurrent;
    const cacheKey = `${match.policyIndex}:${useCurrent ? "c" : match.historyIndex}`;
    const cached = membershipCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const projection = useCurrent
      ? policy.projection
      : policyHistoryOf(policy)[match.historyIndex]?.projection;
    const isMember = checkPrincipalPolicyMemberInCore(
      projectionUserIds(projection),
      userArtifact,
    );
    membershipCache.set(cacheKey, isMember);
    return isMember;
  });
}
