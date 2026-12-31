import { computePrincipalStateHash } from "@tearleads/crypto";
import type {
  OrganizationProvisioningRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import { USER_KEY_EPOCH_STALE_ERROR_CODE } from "@tearleads/validators/response";
import { OrganizationManagerError } from "../errors";
import { assertCreatedGroupPolicyName } from "../groups/groupPolicyName";
import { groupHeadsEqual } from "../groups/organizationGroupDirectoryValidation";
import { parseOrganizationAuthorityDescriptor } from "../organizationAuthorityDescriptor";
import { OrganizationProvisioningError } from "./provisionOrganizationError";

interface ProvisioningValidationSigner {
  readonly deviceName: string;
  readonly fingerprint: string;
  readonly encapsulationFingerprint: string;
  readonly requireExactUserDeviceStateHash?: boolean | undefined;
  readonly userDeviceStateHash: string;
  readonly userKeyEpoch: number;
  readonly userEncryptionKeyFingerprint: string;
}

interface ProvisioningStructureSigner {
  readonly deviceName: string;
  readonly fingerprint: string;
}

/**
 * Structural checks shared by every bootstrap policy bundle (independent of
 * the signer's live user key epoch).
 */
function validateInitialPolicyBundleStructure(input: {
  bundle: PutPrincipalPolicyRequest;
  firstStateKind: "organization" | "group";
  label: string;
  signer: ProvisioningStructureSigner;
  userId: string;
}): void {
  const { bundle, firstStateKind, label, signer, userId } = input;
  const { memberEnvelopes, projection, state } = bundle;

  if (
    state.signerUserId !== userId ||
    state.signerDeviceId !== signer.deviceName ||
    state.signerUserKeyFingerprint !== signer.fingerprint
  ) {
    throw new OrganizationProvisioningError(
      `${label} signer must match the registering user`,
      400,
    );
  }

  if (
    state.version !== 1 ||
    state.prevStateHash !== null ||
    state.keyEpoch !== 1
  ) {
    throw new OrganizationProvisioningError(
      `${label} state must be the first ${firstStateKind} state`,
      400,
    );
  }

  const onlyProjectionMember = projection[0];
  if (
    projection.length !== 1 ||
    onlyProjectionMember?.userId !== userId ||
    onlyProjectionMember.role !== "admin" ||
    state.memberCount !== 1
  ) {
    throw new OrganizationProvisioningError(
      `${label} projection must contain the registering user as sole admin`,
      400,
    );
  }

  const onlyMemberEnvelope = memberEnvelopes[0];
  if (memberEnvelopes.length !== 1 || onlyMemberEnvelope?.userId !== userId) {
    throw new OrganizationProvisioningError(
      `${label} member envelope must wrap the registering user`,
      400,
    );
  }
}

function validateInitialPolicyBundleUserKeyEpoch(input: {
  bundle: PutPrincipalPolicyRequest;
  label: string;
  signer: ProvisioningValidationSigner;
}): void {
  const { bundle, label, signer } = input;
  const onlyMemberEnvelope = bundle.memberEnvelopes[0];
  if (!onlyMemberEnvelope) {
    throw new OrganizationProvisioningError(
      `${label} member envelope must wrap the registering user`,
      400,
    );
  }
  if (
    (signer.requireExactUserDeviceStateHash !== false &&
      onlyMemberEnvelope.userDeviceStateHash !== signer.userDeviceStateHash) ||
    onlyMemberEnvelope.userKeyEpoch !== signer.userKeyEpoch ||
    onlyMemberEnvelope.memberKeyFingerprint !==
      signer.userEncryptionKeyFingerprint
  ) {
    if (
      signer.requireExactUserDeviceStateHash === false &&
      onlyMemberEnvelope.userKeyEpoch < signer.userKeyEpoch
    ) {
      throw new OrganizationProvisioningError(
        `${label} member envelope targets a stale user key epoch`,
        409,
        USER_KEY_EPOCH_STALE_ERROR_CODE,
      );
    }
    throw new OrganizationProvisioningError(
      `${label} member envelope must wrap the registering user`,
      400,
    );
  }
}

async function validateInitialOrganizationPolicyInput(
  input: OrganizationProvisioningRequest,
  signer: ProvisioningStructureSigner,
): Promise<void> {
  const { encryptedPayload, state } = input.initialOrganizationPolicy;

  const descriptor = parseOrganizationAuthorityDescriptor(
    encryptedPayload.ciphertext,
  );
  if (
    !descriptor ||
    descriptor.organizationId !== input.organizationId ||
    descriptor.adminGroupId !== input.initialAdminGroup.groupId ||
    descriptor.memberGroupId !== input.initialMemberGroup.groupId
  ) {
    throw new OrganizationProvisioningError(
      "initialOrganizationPolicy authority descriptor must bind the reserved groups",
      400,
    );
  }
  if (input.initialOrganizationPolicy.grants.length !== 0) {
    throw new OrganizationProvisioningError(
      "initialOrganizationPolicy cannot contain container grants",
      400,
    );
  }
  const expectedGroupHeads = await Promise.all(
    [input.initialAdminGroup, input.initialMemberGroup].map(async (group) => ({
      principalType: "group" as const,
      principalId: group.groupId,
      version: group.initialGroupPolicy.state.version,
      keyEpoch: group.initialGroupPolicy.state.keyEpoch,
      stateHash: await computePrincipalStateHash(
        group.initialGroupPolicy.state,
      ),
      keyFingerprint: group.initialGroupPolicy.state.keyFingerprint,
    })),
  );
  expectedGroupHeads.sort((left, right) =>
    left.principalId < right.principalId
      ? -1
      : left.principalId > right.principalId
        ? 1
        : 0,
  );
  const commitsExpectedGroupHeads =
    descriptor.groupHeads.length === expectedGroupHeads.length &&
    descriptor.groupHeads.every((head, index) => {
      const expectedHead = expectedGroupHeads[index];
      return Boolean(expectedHead && groupHeadsEqual(head, expectedHead));
    });
  if (!commitsExpectedGroupHeads) {
    throw new OrganizationProvisioningError(
      "initialOrganizationPolicy authority descriptor must commit the reserved group heads",
      400,
    );
  }

  if (
    state.principalType !== "organization" ||
    state.principalId !== input.organizationId
  ) {
    throw new OrganizationProvisioningError(
      "initialOrganizationPolicy state must target the registered organization",
      400,
    );
  }

  validateInitialPolicyBundleStructure({
    bundle: input.initialOrganizationPolicy,
    firstStateKind: "organization",
    label: "initialOrganizationPolicy",
    signer,
    userId: input.userId,
  });
}

function validateInitialGroupInput(input: {
  expectedRole: "admins" | "members";
  group: OrganizationProvisioningRequest["initialAdminGroup"];
  groupLabel: "initialAdminGroup" | "initialMemberGroup";
  signer: ProvisioningStructureSigner;
  targetDescription: string;
  userId: string;
}): void {
  const { expectedRole, group, groupLabel, signer, targetDescription, userId } =
    input;
  const { state } = group.initialGroupPolicy;

  try {
    assertCreatedGroupPolicyName({
      ciphertext: group.initialGroupPolicy.encryptedPayload.ciphertext,
      builtinRole: expectedRole,
      groupId: group.groupId,
      organizationId: "",
    });
  } catch (error) {
    if (error instanceof OrganizationManagerError) {
      throw new OrganizationProvisioningError(error.message, 400);
    }
    throw error;
  }

  if (state.principalType !== "group" || state.principalId !== group.groupId) {
    throw new OrganizationProvisioningError(
      `${groupLabel} policy state must target the ${targetDescription}`,
      400,
    );
  }

  validateInitialPolicyBundleStructure({
    bundle: group.initialGroupPolicy,
    firstStateKind: "group",
    label: `${groupLabel} policy`,
    signer,
    userId,
  });
}

/**
 * Validates epoch-independent structure of client-signed provisioning
 * artifacts before taking locks or reading replay rows.
 */
export async function validateOrganizationProvisioningStructure(
  input: OrganizationProvisioningRequest,
  signer: ProvisioningStructureSigner,
): Promise<void> {
  await validateInitialOrganizationPolicyInput(input, signer);
  validateInitialGroupInput({
    expectedRole: "admins",
    group: input.initialAdminGroup,
    groupLabel: "initialAdminGroup",
    signer,
    targetDescription: "admin group",
    userId: input.userId,
  });
  if (input.initialMemberGroup.groupId === input.initialAdminGroup.groupId) {
    throw new OrganizationProvisioningError(
      "initialMemberGroup must be distinct from initialAdminGroup",
      400,
    );
  }
  validateInitialGroupInput({
    expectedRole: "members",
    group: input.initialMemberGroup,
    groupLabel: "initialMemberGroup",
    signer,
    targetDescription: "member group",
    userId: input.userId,
  });
}

/**
 * Validates that every bootstrap policy's member envelope targets the signer's
 * current user key epoch, throwing 409 `user_key_epoch_stale` when stale.
 */
export function validateOrganizationProvisioningUserKeyEpoch(
  input: OrganizationProvisioningRequest,
  signer: ProvisioningValidationSigner,
): void {
  validateInitialPolicyBundleUserKeyEpoch({
    bundle: input.initialOrganizationPolicy,
    label: "initialOrganizationPolicy",
    signer,
  });
  validateInitialPolicyBundleUserKeyEpoch({
    bundle: input.initialAdminGroup.initialGroupPolicy,
    label: "initialAdminGroup policy",
    signer,
  });
  validateInitialPolicyBundleUserKeyEpoch({
    bundle: input.initialMemberGroup.initialGroupPolicy,
    label: "initialMemberGroup policy",
    signer,
  });
}

/**
 * Validates that the client-signed provisioning artifacts are internally
 * consistent and signed by the founding admin. Shared by user registration and
 * additional-organization creation; throws {@link OrganizationProvisioningError}
 * (400/409) on any mismatch.
 */
export async function validateOrganizationProvisioningInput(
  input: OrganizationProvisioningRequest,
  signer: ProvisioningValidationSigner,
): Promise<void> {
  await validateOrganizationProvisioningStructure(input, signer);
  validateOrganizationProvisioningUserKeyEpoch(input, signer);
}
