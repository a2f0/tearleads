import { bytesToBase64 } from "@tearleads/encoding";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { OrganizationProvisioningRequest } from "@tearleads/validators/request";
import {
  type OrganizationReplacementAuthorization,
  OrganizationReplacementAuthorizationSchema,
} from "@tearleads/validators/util";
import { sameArtifactSignerDevice } from "../keying/core/artifactSigner";
import { serializeKeyingCanonicalJson } from "../keying/core/canonical";
import { KeyingVerificationError } from "../keying/core/verificationError";
import { computePrincipalStateHash } from "../principalState/principalState";
import type { SigningKeyPair } from "../signing/generateKeyPair";
import { sign } from "../signing/sign";
import { decodeCanonicalSignature, verify } from "../signing/verify";

type AuthorizationPayload = Omit<
  OrganizationReplacementAuthorization,
  "signature"
>;
export type OrganizationReplacementProvisioningInput = Pick<
  OrganizationProvisioningRequest,
  | "organizationId"
  | "rootContainerId"
  | "userId"
  | "initialOrganizationPolicy"
  | "initialAdminGroup"
  | "initialMemberGroup"
  | "initialRootContainer"
> & { readonly replacesOrganizationId: string };

const VERIFIED_REPLACEMENT = Symbol("verified-organization-replacement");
export interface VerifiedOrganizationReplacementAuthorization
  extends OrganizationReplacementAuthorization {
  readonly [VERIFIED_REPLACEMENT]: true;
}

function invalid(message: string): never {
  throw new KeyingVerificationError("object_mismatch", message);
}

function assertPersonalGenesis(
  input: OrganizationReplacementProvisioningInput,
): {
  readonly rootMetadataDocumentId: string;
  readonly signerDeviceId: string;
  readonly signerKeyFingerprint: string;
} {
  if (input.organizationId === input.replacesOrganizationId)
    invalid("A replacement must create a fresh organization");
  const { signerDeviceId, signerUserKeyFingerprint: signerKeyFingerprint } =
    input.initialOrganizationPolicy.state;
  for (const [principalType, principalId, policy] of [
    ["organization", input.organizationId, input.initialOrganizationPolicy],
    [
      "group",
      input.initialAdminGroup.groupId,
      input.initialAdminGroup.initialGroupPolicy,
    ],
    [
      "group",
      input.initialMemberGroup.groupId,
      input.initialMemberGroup.initialGroupPolicy,
    ],
  ] as const) {
    const { state, projection } = policy;
    if (
      state.principalType !== principalType ||
      state.principalId !== principalId ||
      state.version !== 1 ||
      state.prevStateHash !== null ||
      state.keyEpoch !== 1 ||
      state.signerUserId !== input.userId ||
      state.signerDeviceId !== signerDeviceId ||
      state.signerUserKeyFingerprint !== signerKeyFingerprint ||
      state.memberCount !== 1 ||
      projection.length !== 1 ||
      projection[0]?.userId !== input.userId ||
      projection[0]?.role !== "admin"
    )
      invalid(
        "A replacement must begin with the founding user as sole authority",
      );
  }
  // The manifest is derived from this signed event and body (and checked
  // against `expectedManifestHash` where it commits), so the genesis is read
  // from them: a create with no predecessor is epoch 1 of its object.
  const { body, event } = input.initialRootContainer;
  if (!isPlainObject(body)) invalid("Replacement root body is invalid");
  const metadataDocumentId: unknown = Reflect.get(body, "metadataDocumentId");
  const grants: unknown = Reflect.get(body, "directGrants");
  const onlyGrant =
    Array.isArray(grants) && grants.length === 1 ? grants[0] : null;
  const eventSignerDeviceId: unknown = Reflect.get(event, "signerDeviceId");
  if (
    Reflect.get(body, "eventType") !== "container.create" ||
    Reflect.get(body, "parentContainerId") !== null ||
    Reflect.get(body, "parentManifestHash") !== null ||
    Reflect.get(body, "systemSlot") !== null ||
    typeof metadataDocumentId !== "string" ||
    !isPlainObject(onlyGrant) ||
    Reflect.get(onlyGrant, "subjectType") !== "group" ||
    Reflect.get(onlyGrant, "subjectId") !== input.initialAdminGroup.groupId ||
    Reflect.get(onlyGrant, "accessLevel") !== "admin" ||
    Reflect.get(event, "eventType") !== "container.create" ||
    Reflect.get(event, "objectKind") !== "container" ||
    Reflect.get(event, "objectId") !== input.rootContainerId ||
    Reflect.get(event, "organizationId") !== input.organizationId ||
    Reflect.get(event, "signerUserId") !== input.userId ||
    typeof eventSignerDeviceId !== "string" ||
    eventSignerDeviceId.length === 0 ||
    !sameArtifactSignerDevice(eventSignerDeviceId, signerDeviceId) ||
    Reflect.get(event, "signerKeyFingerprint") !== signerKeyFingerprint ||
    Reflect.get(event, "previousManifestHash") !== null
  )
    invalid("A replacement must have a fresh private non-system root");
  return {
    rootMetadataDocumentId: metadataDocumentId,
    signerDeviceId,
    signerKeyFingerprint,
  };
}

/** Commits the exact genesis, independently of the HTTP replacement flags. */
export async function organizationReplacementAuthorizationPayload(
  input: OrganizationReplacementProvisioningInput,
): Promise<AuthorizationPayload> {
  const { rootMetadataDocumentId, signerDeviceId, signerKeyFingerprint } =
    assertPersonalGenesis(input);
  return {
    replacesOrganizationId: input.replacesOrganizationId,
    organizationId: input.organizationId,
    rootContainerId: input.rootContainerId,
    userId: input.userId,
    organizationStateHash: await computePrincipalStateHash(
      input.initialOrganizationPolicy.state,
    ),
    adminGroupId: input.initialAdminGroup.groupId,
    adminGroupStateHash: await computePrincipalStateHash(
      input.initialAdminGroup.initialGroupPolicy.state,
    ),
    memberGroupId: input.initialMemberGroup.groupId,
    memberGroupStateHash: await computePrincipalStateHash(
      input.initialMemberGroup.initialGroupPolicy.state,
    ),
    rootManifestHash: input.initialRootContainer.expectedManifestHash,
    rootMetadataDocumentId,
    signerDeviceId,
    signerKeyFingerprint,
  };
}

export function organizationReplacementSigningBytes(
  payload: AuthorizationPayload,
): Uint8Array {
  return new TextEncoder().encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.organization-replacement.v2",
      replacesOrganizationId: payload.replacesOrganizationId,
      organizationId: payload.organizationId,
      rootContainerId: payload.rootContainerId,
      userId: payload.userId,
      organizationStateHash: payload.organizationStateHash,
      adminGroupId: payload.adminGroupId,
      adminGroupStateHash: payload.adminGroupStateHash,
      memberGroupId: payload.memberGroupId,
      memberGroupStateHash: payload.memberGroupStateHash,
      rootManifestHash: payload.rootManifestHash,
      rootMetadataDocumentId: payload.rootMetadataDocumentId,
      signerDeviceId: payload.signerDeviceId,
      signerKeyFingerprint: payload.signerKeyFingerprint,
    }),
  );
}

/** Only locally built personal genesis artifacts may receive this authorization. */
export async function signOrganizationReplacementAuthorization(
  input: OrganizationReplacementProvisioningInput,
  keys: Pick<SigningKeyPair, "signingPrivateKey">,
): Promise<OrganizationReplacementAuthorization> {
  const payload = await organizationReplacementAuthorizationPayload(input);
  return OrganizationReplacementAuthorizationSchema.parse({
    ...payload,
    signature: bytesToBase64(
      sign(
        organizationReplacementSigningBytes(payload),
        keys.signingPrivateKey,
      ),
    ),
  });
}

export function verifyOrganizationReplacementAuthorization(
  value: unknown,
  publicKey: Uint8Array,
): VerifiedOrganizationReplacementAuthorization {
  const parsed = OrganizationReplacementAuthorizationSchema.safeParse(value);
  if (!parsed.success)
    invalid("Organization replacement authorization is missing or malformed");
  const authorization = parsed.data;
  const signature = decodeCanonicalSignature(authorization.signature);
  if (!signature) {
    throw new KeyingVerificationError(
      "signature_mismatch",
      "Organization replacement signature is invalid",
    );
  }
  if (
    !verify(
      signature,
      organizationReplacementSigningBytes(authorization),
      publicKey,
    )
  ) {
    throw new KeyingVerificationError(
      "signature_mismatch",
      "Organization replacement signature is invalid",
    );
  }
  if (authorization.organizationId === authorization.replacesOrganizationId)
    invalid("Organization replacement does not name a fresh destination");
  return Object.freeze({
    ...authorization,
    [VERIFIED_REPLACEMENT]: true as const,
  });
}
