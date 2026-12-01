import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type PrincipalPolicyAuthorization,
  principalPolicyMatchesReference,
  type ReferencedPrincipalHead,
} from "@tearleads/crypto";
import type {
  AccessManifestBundleWireResponse,
  ProjectionPolicyEvidenceResponse,
} from "@tearleads/validators/response";
import {
  getCurrentPrincipalState,
  getPrincipalStatesForReferences,
  principalStateReferenceKey,
  type StoredPrincipalState,
} from "../../access/read/principalStateStore";
import { principalHistoryHead } from "./principalHistoryRecords";
import { loadPrincipalPolicySelections } from "./principalPolicySelections";
import { loadProjectionDirectoryBindings } from "./projectionDirectoryBindings";
import {
  issueProjectionPolicyHistoryGrant,
  type ProjectionPolicyHistoryScope,
} from "./projectionPolicyHistoryGrant";
import { projectionPolicyReferences } from "./projectionPolicyReferences";
import {
  PrincipalPolicyError,
  toPrincipalStatePayloadResponse,
} from "./shared";

function reject(message: string): never {
  throw new PrincipalPolicyError(message, 409);
}

function identity(head: ReferencedPrincipalHead): string {
  return `${head.principalType}:${head.principalId}`;
}

async function loadBindingPayloads(
  executor: DatabaseSession,
  organization: StoredPrincipalState,
  bindings: Awaited<ReturnType<typeof loadProjectionDirectoryBindings>>,
): Promise<ProjectionPolicyEvidenceResponse["organizationPayloads"]> {
  const payloads = new Map(
    [...bindings.latest.values()].map((head) => {
      const payload = bindings.bindingPayloadByGroupState.get(head.stateHash);
      if (!payload) reject("Projection group directory binding missing");
      return [payload.stateHash, payload] as const;
    }),
  );
  // A state row is immutable per (type, id, state hash), so the current
  // organization state already read serves the current directory's payloads.
  const organizationKey = principalStateReferenceKey(organization);
  const payloadStates = await getPrincipalStatesForReferences(
    [...payloads.values()].filter(
      (payload) => principalStateReferenceKey(payload) !== organizationKey,
    ),
    executor,
  );
  payloadStates.set(organizationKey, organization);
  return [...payloads.values()].map((payload) => {
    const state = payloadStates.get(principalStateReferenceKey(payload));
    if (
      state?.principalType !== "organization" ||
      state.principalId !== organization.principalId ||
      state.version > organization.version
    )
      reject("Projection directory payload state is outside its organization");
    return {
      reference: principalHistoryHead(state),
      payload: toPrincipalStatePayloadResponse(payload),
    };
  });
}

const executorVerifiedPoliciesBrand: unique symbol = Symbol(
  "ExecutorVerifiedPrincipalPolicies",
);

/**
 * Opaque witness binding cryptographically verified `PrincipalPolicyAuthorization`
 * values to the exact `DatabaseSession` that verified them against live heads.
 */
export class ExecutorVerifiedPrincipalPolicies {
  readonly [executorVerifiedPoliciesBrand] = true;

  private constructor(
    readonly executor: DatabaseSession,
    readonly policies: readonly PrincipalPolicyAuthorization[],
  ) {}

  static fromAccessVerification(
    executor: DatabaseSession,
    policies: readonly PrincipalPolicyAuthorization[],
  ): ExecutorVerifiedPrincipalPolicies {
    return new ExecutorVerifiedPrincipalPolicies(executor, policies);
  }

  static merge(
    executor: DatabaseSession,
    groups: readonly ExecutorVerifiedPrincipalPolicies[],
  ): ExecutorVerifiedPrincipalPolicies {
    const byReference = new Map<string, PrincipalPolicyAuthorization>();
    for (const group of groups) {
      if (group.executor !== executor) continue;
      for (const policy of group.policies) {
        byReference.set(
          `${policy.principalType}:${policy.principalId}:${policy.version}:${policy.stateHash}`,
          policy,
        );
      }
    }
    return new ExecutorVerifiedPrincipalPolicies(executor, [
      ...byReference.values(),
    ]);
  }
}

function policyExactHeadMatches(
  policy: PrincipalPolicyAuthorization,
  reference: ReferencedPrincipalHead,
): boolean {
  return (
    policy.principalType === reference.principalType &&
    policy.principalId === reference.principalId &&
    policy.version === reference.version &&
    policy.stateHash === reference.stateHash &&
    policy.keyEpoch === reference.keyEpoch &&
    policy.state.keyFingerprint === reference.keyFingerprint
  );
}

function partitionVerifiedPrincipalReferences(
  required: readonly ReferencedPrincipalHead[],
  verifiedPolicies: readonly PrincipalPolicyAuthorization[],
): {
  readonly accepted: PrincipalPolicyAuthorization[];
  readonly remaining: ReferencedPrincipalHead[];
} {
  if (verifiedPolicies.length === 0) {
    return { accepted: [], remaining: [...required] };
  }
  const byPrincipal = new Map<string, ReferencedPrincipalHead[]>();
  for (const reference of required) {
    const key = identity(reference);
    const list = byPrincipal.get(key) ?? [];
    list.push(reference);
    byPrincipal.set(key, list);
  }
  const accepted: PrincipalPolicyAuthorization[] = [];
  const remaining: ReferencedPrincipalHead[] = [];
  for (const list of byPrincipal.values()) {
    const distinctVersions = new Set(
      list.map(
        (ref) =>
          `${ref.version}:${ref.stateHash}:${ref.keyEpoch}:${ref.keyFingerprint}`,
      ),
    );
    const first = list[0];
    const match =
      distinctVersions.size === 1 && first
        ? verifiedPolicies.find((policy) =>
            policyExactHeadMatches(policy, first),
          )
        : undefined;
    if (match) {
      accepted.push(match);
      continue;
    }
    remaining.push(...list);
  }
  return { accepted, remaining };
}

/** Call after object access verification; grants never confer verification trust. */
export async function loadProjectionPolicyEvidence(input: {
  readonly executor: DatabaseSession;
  readonly scope: ProjectionPolicyHistoryScope;
  readonly bundles: readonly AccessManifestBundleWireResponse[];
  readonly verifiedPolicies?: ExecutorVerifiedPrincipalPolicies | undefined;
}): Promise<ProjectionPolicyEvidenceResponse> {
  const { organizationId } = input.scope;
  const references = projectionPolicyReferences(input.bundles, organizationId);
  if (references.length === 0)
    return { organization: null, organizationPayloads: [], groups: [] };
  const organization = await getCurrentPrincipalState(
    "organization",
    organizationId,
    input.executor,
  );
  if (!organization) reject("Projection organization policy missing");
  const bindings = await loadProjectionDirectoryBindings({
    executor: input.executor,
    organization,
    groupIds: references
      .filter((reference) => reference.principalType === "group")
      .map((reference) => reference.principalId),
  });
  const heads = [organization, ...bindings.latest.values()];
  const byPrincipal = new Map(heads.map((head) => [identity(head), head]));
  for (const reference of references) {
    const bound = byPrincipal.get(identity(reference));
    if (!bound || reference.version > bound.version)
      reject("Projection citation exceeds its signed directory head");
  }
  const organizationPayloads = await loadBindingPayloads(
    input.executor,
    organization,
    bindings,
  );
  const required = [
    ...references,
    ...heads,
    ...organizationPayloads.map(({ reference }) => reference),
  ];
  const { accepted, remaining } = partitionVerifiedPrincipalReferences(
    required,
    input.verifiedPolicies?.executor === input.executor
      ? input.verifiedPolicies.policies
      : [],
  );
  const selections: PrincipalPolicyAuthorization[] = [
    ...accepted,
    ...(remaining.length > 0
      ? await loadPrincipalPolicySelections(input.executor, remaining)
      : []),
  ];
  for (const reference of required)
    if (
      !selections.some((policy) =>
        principalPolicyMatchesReference({ policy, reference }),
      )
    )
      reject("Projection policy citation lacks verified inclusion");
  const source = (head: ReferencedPrincipalHead) => ({
    head: principalHistoryHead(head),
    grant: issueProjectionPolicyHistoryGrant({ ...input.scope, head }),
  });
  return {
    organization: source(organization),
    organizationPayloads,
    groups: [...bindings.latest.values()].map(source),
  };
}
