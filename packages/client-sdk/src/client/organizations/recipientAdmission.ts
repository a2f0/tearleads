import type {
  ContainerAccessLevel,
  ReferencedPrincipalHead,
} from "@tearleads/crypto";
import {
  computeUserIdentityBundleFingerprint,
  KeyingVerificationError,
  resolveUserEncryptionKey,
  toFingerprint,
  userDeviceChainMatchesReference,
} from "@tearleads/crypto";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import { principalHeadMatchesReference } from "../../data/principalContracts/organizationAuthorityDescriptor";
import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import {
  runWithSecurityIncidentReporting,
  type SecurityIncidentReporter,
} from "../../data/shared/securityIncidents";
import { DatabaseUnavailableError } from "../../data/sqlite/availability/databaseUnavailable";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import {
  type StagedUserIdentityResolver,
  type TrustedUserIdentityResolver,
  UnverifiedUserIdentityError,
} from "../../data/trustedUserIdentity";
import {
  isRosterVouchedRecipient,
  type RosterAdmissionEvidence,
  type RosterAdmissionPin,
} from "../../workflows/organizations/memberships/rosterVouchedAdmission";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import {
  currentOrganizationMutation,
  currentOrganizationSigningMutation,
} from "./principalMutationScope";
import { createRosterAdmissionEvidence } from "./rosterAdmissionEvidence";

export { loadServedStateEnvelopes } from "./rosterAdmissionEvidence";

type AdmissionRuntimeService = Pick<
  InternalRuntime,
  "identityLinks" | "sessionGeneration" | "workflowInput"
>;

/** Thrown inside the staged scope so a refused recipient publishes nothing. */
class RecipientNotVouched extends Error {}

async function stagedPin(
  candidate: NonNullable<Awaited<ReturnType<StagedUserIdentityResolver>>>,
): Promise<RosterAdmissionPin> {
  return {
    encapsulationKeyFingerprint: candidate.encapsulationKeyFingerprint,
    identityBundleFingerprint:
      await computeUserIdentityBundleFingerprint(candidate),
    signingKeyFingerprint: candidate.signingKeyFingerprint,
    verified: false,
  };
}

/**
 * Admit against the server's first answers without pinning them: the
 * recipient's answer, and that of any historical signer the chain needs but
 * this device has not pinned (a departed admin seen only in older Members
 * states), are staged. Each is checked against its committed Members bundle,
 * and all are pinned as observed only once the signed roster vouches for the
 * recipient's exact identity bundle. A substituted answer leaves no pin, so a
 * corrected retry or the honest identity link still succeeds.
 */
async function resolveStagedUserEncryptionKeyFingerprint(input: {
  readonly candidate: NonNullable<
    Awaited<ReturnType<StagedUserIdentityResolver>>
  >;
  readonly evidence: RosterAdmissionEvidence;
  readonly id: string;
  readonly pin: RosterAdmissionPin | undefined;
  readonly reference: {
    readonly userDeviceStateHash: string;
    readonly userKeyEpoch: number;
  };
  readonly resolve: StagedUserIdentityResolver;
  readonly resolver: TrustedUserIdentityResolver;
  readonly userId: string;
}): Promise<string | null> {
  const direct = await input.evidence.resolveUserEncryptionKeyFingerprint(
    input.id,
    input.reference,
    input.pin,
  );
  if (direct) return direct;
  const userDeviceChain = input.resolver.userDeviceChain;
  if (!userDeviceChain) return null;
  const staged =
    input.id === input.userId ? input.candidate : await input.resolve(input.id);
  if (!staged) return null;
  const progress = await userDeviceChain(staged, {
    stateHash: input.reference.userDeviceStateHash,
  });
  if (!progress) return null;
  const resolved = resolveUserEncryptionKey(
    progress,
    input.reference.userKeyEpoch,
  );
  if (!resolved) return null;
  return userDeviceChainMatchesReference({
    progress,
    reference: {
      userId: input.id,
      userDeviceStateHash: input.reference.userDeviceStateHash,
      userKeyEpoch: input.reference.userKeyEpoch,
      keyFingerprint: resolved.userEncryptionKeyFingerprint,
    },
  })
    ? resolved.userEncryptionKeyFingerprint
    : null;
}

async function verifyStagedDeviceSigner(input: {
  readonly candidate: NonNullable<
    Awaited<ReturnType<StagedUserIdentityResolver>>
  >;
  readonly claim: {
    readonly deviceId: string;
    readonly signingKeyFingerprint: string;
    readonly stateHash: string;
  };
  readonly evidence: RosterAdmissionEvidence;
  readonly id: string;
  readonly pin: RosterAdmissionPin | undefined;
  readonly resolve: StagedUserIdentityResolver;
  readonly resolver: TrustedUserIdentityResolver;
  readonly userId: string;
}): Promise<boolean> {
  if (input.evidence.verifyDeviceSigner) {
    const direct = await input.evidence.verifyDeviceSigner(
      input.id,
      input.claim,
      input.pin,
    );
    if (direct) return true;
    // A false verdict against an existing durable pin is a real mismatch, not
    // an unpinned historical signer; only fall back to the staged identity when
    // no durable pin exists.
    if ((await input.evidence.loadPin(input.id)) !== null) return false;
  }
  const deviceSigner = input.resolver.deviceSigner;
  if (!deviceSigner) return false;
  const staged =
    input.id === input.userId ? input.candidate : await input.resolve(input.id);
  if (!staged) return false;
  let deviceKey: Uint8Array | null;
  try {
    deviceKey = await deviceSigner(staged, input.claim);
  } catch (error) {
    if (
      error instanceof KeyingVerificationError &&
      error.code === "signer_mismatch"
    ) {
      return false;
    }
    throw error;
  }
  if (!deviceKey) return false;
  return (await toFingerprint(deviceKey)) === input.claim.signingKeyFingerprint;
}

async function isStagedRosterVouchedRecipient(
  userId: string,
  evidence: RosterAdmissionEvidence,
  resolver: TrustedUserIdentityResolver,
  assertCurrent: (() => void) | undefined,
): Promise<boolean> {
  // Without staging, admit only a durable pin: never pin before the roster.
  if (!resolver.withPinnedIdentities)
    return isRosterVouchedRecipient(userId, evidence);
  try {
    return await resolver.withPinnedIdentities(
      [userId],
      async (resolve) => {
        const candidate = await resolve(userId);
        const vouched =
          candidate !== null &&
          (await isRosterVouchedRecipient(userId, {
            ...evidence,
            loadPin: async (id) => {
              const pin = await evidence.loadPin(id);
              if (pin) return pin;
              const staged = id === userId ? candidate : await resolve(id);
              return staged ? stagedPin(staged) : null;
            },
            resolveUserEncryptionKeyFingerprint: (id, reference, pin) =>
              resolveStagedUserEncryptionKeyFingerprint({
                candidate,
                evidence,
                id,
                pin,
                reference,
                resolve,
                resolver,
                userId,
              }),
            verifyDeviceSigner: (id, claim, pin) =>
              verifyStagedDeviceSigner({
                candidate,
                claim,
                evidence,
                id,
                pin,
                resolve,
                resolver,
                userId,
              }),
          }));
        if (!vouched) throw new RecipientNotVouched();
        return true;
      },
      { publish: true, assertCurrent },
    );
  } catch (error) {
    if (error instanceof RecipientNotVouched) return false;
    throw error;
  }
}

/**
 * Whether the signed roster vouches for `userId` on this device, for exactly
 * the domain-scoped signing and encapsulation identity bundle the server
 * serves. Served material that fails verification is recorded as a security
 * incident before the error propagates.
 */
export function isReportedRosterVouchedRecipient(input: {
  readonly evidence: RosterAdmissionEvidence;
  readonly organizationId: string;
  readonly reportSecurityIncident: SecurityIncidentReporter;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly userId: string;
  /** The admission's lifetime, checked inside every pin write. */
  readonly assertCurrent?: (() => void) | undefined;
}): Promise<boolean> {
  const { evidence, userId } = input;
  return runWithSecurityIncidentReporting(
    input.reportSecurityIncident,
    {
      objectId: userId,
      objectKind: "user",
      operation: "container.share.roster_vouch",
      organizationId: input.organizationId,
    },
    () =>
      isStagedRosterVouchedRecipient(
        userId,
        evidence,
        input.resolveTrustedUserIdentity,
        input.assertCurrent,
      ),
  );
}

type RecipientAdmission =
  | { readonly status: "verified" }
  | { readonly status: "roster"; readonly head: ReferencedPrincipalHead };

async function requireOrganizationRecipient(
  service: AdmissionRuntimeService,
  admittingExecSql: ExecSql,
  userId: string,
): Promise<RecipientAdmission> {
  try {
    await service.identityLinks.requireVerified(userId, admittingExecSql);
    return { status: "verified" };
  } catch (error) {
    const runtime = service.workflowInput();
    const organizationId = runtime.auth.organizationId;
    if (!(error instanceof UnverifiedUserIdentityError) || !organizationId)
      throw error;
    const evidence = createRosterAdmissionEvidence(
      service,
      admittingExecSql,
      organizationId,
    );
    if (!evidence) throw error;
    let head: ReferencedPrincipalHead | undefined;
    const vouched = await isReportedRosterVouchedRecipient({
      assertCurrent: admissionLifetime(service, admittingExecSql),
      evidence: {
        ...evidence,
        async loadCurrentMembers() {
          const members = await evidence.loadCurrentMembers();
          head = members.head;
          return members;
        },
      },
      organizationId,
      reportSecurityIncident: runtime.util.reportSecurityIncident,
      resolveTrustedUserIdentity: runtime.resolveTrustedUserIdentity,
      userId,
    });
    if (!vouched || !head) throw error;
    return { status: "roster", head };
  }
}

function admissionLifetime(service: AdmissionRuntimeService, execSql: ExecSql) {
  const scope = currentOrganizationMutation(service);
  return () => {
    if (scope.runtime.infra.execSql !== execSql || !scope.stillCurrent())
      throw new DatabaseUnavailableError(
        "The active identity or database changed while admitting this user. Try again.",
      );
  };
}

/** Full-bundle roster authentication admits read, write, and admin shares. */
export async function requireShareRecipient(
  service: AdmissionRuntimeService,
  admittingExecSql: ExecSql,
  userId: string,
  _accessLevel: ContainerAccessLevel,
): Promise<void> {
  const assertCurrent = admissionLifetime(service, admittingExecSql);
  assertCurrent();
  await requireOrganizationRecipient(service, admittingExecSql, userId);
  assertCurrent();
}

export type GroupMemberAdmission = (
  members: Pick<
    PrincipalPolicyBundleResponse,
    "currentState" | "currentProjection"
  >,
) => Promise<void>;

/** The proof is usable only at its exact Members head, within this runtime. */
export async function requireGroupMemberAdmission(
  service: AdmissionRuntimeService,
  admittingExecSql: ExecSql,
  userId: string,
): Promise<GroupMemberAdmission> {
  const assertCurrent = admissionLifetime(service, admittingExecSql);
  assertCurrent();
  const admission = await requireOrganizationRecipient(
    service,
    admittingExecSql,
    userId,
  );
  assertCurrent();
  return async (members) => {
    assertCurrent();
    if (!members.currentProjection.some((member) => member.userId === userId)) {
      // A retry may find the user removed since the proof. Enrollment still
      // requires this device's self/link anchor, never an earlier roster proof.
      await service.identityLinks.requireVerified(userId, admittingExecSql);
    } else if (
      admission.status === "roster" &&
      !principalHeadMatchesReference(members.currentState, admission.head)
    ) {
      throw new ProjectionDependencyUnavailableError(
        "Members changed while admitting this user. Try again.",
      );
    }
    assertCurrent();
  };
}

/** Capture the mutation scope before obtaining its head-bound admission proof. */
export async function admitGroupMutation(
  service: AdmissionRuntimeService &
    Pick<InternalRuntime, "identityTrustDomain">,
  userId: string,
) {
  const mutation = currentOrganizationSigningMutation(service);
  const admission = await requireGroupMemberAdmission(
    service,
    mutation.runtime.infra.execSql,
    userId,
  );
  if (!mutation.stillCurrent())
    throw new DatabaseUnavailableError(
      "The active database changed while admitting this user. Try again.",
    );
  return { ...mutation, admission };
}
