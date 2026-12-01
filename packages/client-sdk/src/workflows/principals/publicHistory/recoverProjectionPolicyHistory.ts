import {
  KeyingVerificationError,
  type PrincipalPolicyExternalAuthority,
  type ReferencedPrincipalHead,
  type VerifiedPrincipalPolicySelection,
} from "@tearleads/crypto";
import type { ProjectionPolicyEvidenceResponse } from "@tearleads/validators/response";
import { assertProjectionVerificationCurrent } from "../../../data/keyingProjectionVerification/types";
import { principalHeadMatchesReference } from "../../../data/principalContracts/organizationAuthorityDescriptor";
import type { PublicPrincipalHistoryOptions } from "./publicPrincipalHistoryTypes";
import { publicProjectionDirectoryBindings } from "./publicProjectionDirectory";
import {
  type PublicProjectionPrincipal,
  recoverPublicProjectionPrincipal,
  recoverSelectedPublicProjectionPrincipal,
  rejectPublicProjection,
  selectPublicProjectionPrincipal,
} from "./publicProjectionPrincipal";

export interface ProjectionPolicyHistoryRecoveryOptions
  extends Omit<
    PublicPrincipalHistoryOptions,
    | "source"
    | "loadExternalAuthority"
    | "strictAdmins"
    | "authorityGroupId"
    | "replay"
  > {
  readonly evidence: ProjectionPolicyEvidenceResponse;
  readonly references: readonly ReferencedPrincipalHead[];
}

function assertSourceCoverage(
  evidence: ProjectionPolicyEvidenceResponse,
  references: readonly ReferencedPrincipalHead[],
): void {
  const sources = [evidence.organization, ...evidence.groups];
  for (const reference of references)
    if (
      !sources.some(
        (source) =>
          source &&
          source.head.principalType === reference.principalType &&
          source.head.principalId === reference.principalId &&
          source.head.version >= reference.version,
      )
    )
      rejectPublicProjection("required citation has no covering source");
}

async function externalAuthority(
  admins: PublicProjectionPrincipal,
  references: readonly ReferencedPrincipalHead[],
  cachedPrefix = false,
): Promise<PrincipalPolicyExternalAuthority | undefined> {
  const head = admins.options.source.head;
  if (!references.length) return undefined;
  if (
    cachedPrefix &&
    references.some((reference) => reference.version > head.version)
  )
    throw new KeyingVerificationError(
      "missing_dependency",
      "Cached group history requires a newer Admins source",
    );
  if (
    references.some(
      (reference) =>
        reference.principalId !== head.principalId ||
        reference.version > head.version,
    )
  )
    rejectPublicProjection(
      "external authority exceeds the bound Admins source",
    );
  const policies = await selectPublicProjectionPrincipal(admins, references);
  const states = new Map(
    policies.flatMap((policy) =>
      // Only this page's citations and the bound source head are authority for
      // this verification step. A retained newer prefix is not another citation.
      policy.retainedHistory
        .filter(({ state }) =>
          [head, ...references].some((reference) =>
            principalHeadMatchesReference(state, reference),
          ),
        )
        .map(
          ({ state, projection }) =>
            [
              state.version,
              {
                head: {
                  principalType: "group" as const,
                  principalId: state.principalId,
                  version: state.version,
                  stateHash: state.stateHash,
                  keyEpoch: state.keyEpoch,
                  keyFingerprint: state.keyFingerprint,
                },
                projection,
              },
            ] as const,
        ),
    ),
  );
  return {
    currentHead: { ...head, principalType: "group" },
    states: [...states.values()],
  };
}

async function allSettledOrThrow<T>(
  tasks: ReadonlyArray<Promise<T>>,
): Promise<T[]> {
  const settled = await Promise.allSettled(tasks);
  const values: T[] = [];
  for (const item of settled) {
    if (item.status === "rejected") {
      throw item.reason;
    }
    values.push(item.value);
  }
  return values;
}

/** Public authorization only; no current-policy cache or checkpoint is written. */
export async function recoverProjectionPolicyHistory(
  input: ProjectionPolicyHistoryRecoveryOptions,
): Promise<VerifiedPrincipalPolicySelection[]> {
  assertProjectionVerificationCurrent(
    () => !input.signal?.aborted && input.stillCurrent(),
  );
  input = { ...input, references: structuredClone(input.references) };
  const evidence = structuredClone(input.evidence);
  assertSourceCoverage(evidence, input.references);
  if (!evidence.organization) {
    if (evidence.groups.length || evidence.organizationPayloads.length)
      rejectPublicProjection("group evidence requires organization history");
    return [];
  }
  if (evidence.organization.head.principalType !== "organization")
    rejectPublicProjection("organization source has the wrong principal type");
  const { principal: organization, policies: organizationSelection } =
    await recoverSelectedPublicProjectionPrincipal(
      {
        ...input,
        source: evidence.organization,
      },
      [
        ...input.references,
        ...evidence.organizationPayloads.map(({ reference }) => reference),
      ],
    );
  // The recovery's own selection names the directory bindings; selecting the
  // same citations again at once only repeated its reads. Every principal,
  // the organization first, is selected against a fresh pin read below.
  const bindings = await publicProjectionDirectoryBindings(
    evidence,
    organization,
    organizationSelection,
  );
  const principals = new Map<string, PublicProjectionPrincipal>();
  const adminHeads = [...bindings.values()].map(({ adminHead }) => adminHead);
  const adminIds = [...new Set(adminHeads.map((head) => head.principalId))];
  // Admin and non-admin group recoveries overlap their HTTP page reads per tier
  // while `createExecSql` serializes every SQLite transaction (`runSerializedSqlMutation`),
  // and `PublicProjectionPrincipal` coalesces concurrent external-authority
  // replays onto one in-flight promise.
  const recoveredAdmins = await allSettledOrThrow(
    adminIds.map(async (adminId) => {
      const source = evidence.groups.find(
        (group) => group.head.principalId === adminId,
      );
      if (!source) rejectPublicProjection("signed Admins source is missing");
      return [
        adminId,
        await recoverPublicProjectionPrincipal(
          { ...input, source, strictAdmins: true },
          [...input.references, ...adminHeads],
        ),
      ] as const;
    }),
  );
  for (const [adminId, principal] of recoveredAdmins) {
    principals.set(adminId, principal);
  }
  const nonAdminSources = evidence.groups.filter(
    (source) => !principals.has(source.head.principalId),
  );
  const recoveredNonAdmins = await allSettledOrThrow(
    nonAdminSources.map(async (source) => {
      const binding = bindings.get(source.head.principalId);
      const admins = binding && principals.get(binding.adminHead.principalId);
      if (!admins) rejectPublicProjection("verified Admins history is missing");
      return [
        source.head.principalId,
        await recoverPublicProjectionPrincipal(
          {
            ...input,
            source,
            authorityGroupId: admins.options.source.head.principalId,
            loadExternalAuthority: (references, cachedPrefix) =>
              externalAuthority(admins, references, cachedPrefix),
          },
          input.references,
        ),
      ] as const;
    }),
  );
  for (const [groupId, principal] of recoveredNonAdmins) {
    principals.set(groupId, principal);
  }
  const policies: VerifiedPrincipalPolicySelection[] = [];
  for (const principal of [organization, ...principals.values()])
    policies.push(...(await selectPublicProjectionPrincipal(principal)));
  return policies;
}
