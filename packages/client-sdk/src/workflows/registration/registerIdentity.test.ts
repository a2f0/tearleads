import { expect, test } from "bun:test";
import {
  computePrincipalStateHash,
  computeUserIdentityBundleFingerprint,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  LEGAL_TERMS_OUTDATED_ERROR_CODE,
  LEGAL_TERMS_VERSION,
} from "@tearleads/validators/legalTerms";
import type {
  CreateOrganizationGroupRequest,
  ProvisionedDocumentRequest,
  ProvisionedSystemContainerRequest,
  RegistrationRequest,
} from "@tearleads/validators/request";
import { execSqlClientFromExecSql } from "../../../test/helpers/data/execSqlClient";
import { respondToRegistration } from "../../../test/helpers/data/organizationProvisioningResponder";
import { createSyntheticUserEncryptionKeyTarget } from "../../../test/helpers/data/userEncryptionKeyFixtures";
import { sqlContainerContentsPersistence } from "../../data/persistence/container-contents/containerContentsPersistence";
import { PrincipalPolicyBundleRepository } from "../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import { parseOrganizationAuthorityDescriptor } from "../../data/principalContracts/organizationAuthorityDescriptor";
import { buildInitialOrganizationPolicyRequest } from "../../data/principals/organizationPolicyRequest";
import { LegalTermsOutdatedError } from "./legalTermsOutdatedError";
import { type RegistrationApi, registerIdentity } from "./registerIdentity";

interface CapturedRegistrationRequest {
  acceptedLegalTermsVersion: string;
  userId: string;
  organizationId: string;
  rootContainerId: string;
  signingPublicKey: Uint8Array;
  encapsulationPublicKey: Uint8Array;
  initialAdminGroup: CreateOrganizationGroupRequest;
  initialMemberGroup: CreateOrganizationGroupRequest;
  initialOrganizationPolicy: RegistrationRequest["initialOrganizationPolicy"];
  initialRootContainer: RegistrationRequest["initialRootContainer"];
  initialRootMetadataDocument: ProvisionedDocumentRequest;
  initialRosterProfileContainer: ProvisionedSystemContainerRequest;
  initialRosterProfileDocument: ProvisionedDocumentRequest;
  initialOrganizationMetadataContainer: ProvisionedSystemContainerRequest;
  initialOrganizationProfileDocument: ProvisionedDocumentRequest;
}

type RegisterUserParameters = Parameters<RegistrationApi["registerUser"]>;

function captureRegistrationRequest(
  args: RegisterUserParameters,
): CapturedRegistrationRequest {
  const [
    userId,
    organizationId,
    rootContainerId,
    signingPublicKey,
    encapsulationPublicKey,
    initialAdminGroup,
    initialMemberGroup,
    initialOrganizationPolicy,
    initialRootContainer,
    initialRootMetadataDocument,
    initialRosterProfileContainer,
    initialRosterProfileDocument,
    initialOrganizationMetadataContainer,
    initialOrganizationProfileDocument,
    ,
    acceptedLegalTermsVersion,
  ] = args;
  if (!initialRosterProfileContainer) {
    throw new Error("Expected initial roster profile container request");
  }
  if (!initialRosterProfileDocument) {
    throw new Error("Expected initial roster profile document request");
  }
  if (!initialOrganizationMetadataContainer) {
    throw new Error("Expected initial organization metadata container request");
  }
  if (!initialOrganizationProfileDocument) {
    throw new Error("Expected initial organization profile document request");
  }
  return {
    acceptedLegalTermsVersion,
    userId,
    organizationId,
    rootContainerId,
    signingPublicKey,
    encapsulationPublicKey,
    initialAdminGroup,
    initialMemberGroup,
    initialOrganizationPolicy,
    initialRootContainer,
    initialRootMetadataDocument,
    initialRosterProfileContainer,
    initialRosterProfileDocument,
    initialOrganizationMetadataContainer,
    initialOrganizationProfileDocument,
  };
}

function expectCapturedRegistration(
  captured: CapturedRegistrationRequest | null,
): CapturedRegistrationRequest {
  expect(captured).not.toBeNull();
  if (!captured) {
    throw new Error("Expected registration request to be captured");
  }

  return captured;
}

test("buildInitialOrganizationPolicyRequest creates the initial admin organization policy", async () => {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const organizationId = crypto.randomUUID();
  const adminGroupId = crypto.randomUUID();
  const memberGroupId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const groupHeads = [adminGroupId, memberGroupId].map((principalId) => ({
    principalType: "group" as const,
    principalId,
    version: 1,
    keyEpoch: 1,
    stateHash: `state-${principalId}`,
    keyFingerprint: `key-${principalId}`,
  }));

  const policy = await buildInitialOrganizationPolicyRequest({
    identityTrustDomain: "https://api.example.test",
    adminGroupId,
    groupHeads: [...groupHeads].sort((left, right) =>
      left.principalId.localeCompare(right.principalId),
    ),
    encapsulationPublicKey: encapsulationKeyPair.publicKey,
    memberGroupId,
    organizationId,
    signingKeyPair,
    userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
      publicKey: encapsulationKeyPair.publicKey,
      userId,
    }),
    userId,
  });

  expect(policy.state.principalType).toBe("organization");
  expect(policy.state.principalId).toBe(organizationId);
  expect(policy.state.version).toBe(1);
  expect(policy.state.prevStateHash).toBeNull();
  expect(policy.state.keyEpoch).toBe(1);
  expect(policy.state.signerUserId).toBe(userId);
  expect(policy.state.signerUserKeyFingerprint).toBe(
    await toFingerprint(signingKeyPair.signingPublicKey),
  );
  expect(policy.encryptedPayload).toEqual({ ciphertext: expect.any(String) });
  expect(
    parseOrganizationAuthorityDescriptor(policy.encryptedPayload.ciphertext),
  ).toEqual({
    version: 2,
    organizationId,
    adminGroupId,
    memberGroupId,
    groupHeads: [...groupHeads].sort((left, right) =>
      left.principalId.localeCompare(right.principalId),
    ),
  });
  expect(policy.projection).toEqual([
    {
      userId: userId,
      identityBundleFingerprint: await computeUserIdentityBundleFingerprint({
        identityTrustDomain: "https://api.example.test",
        userId: userId,
        signingPublicKey: signingKeyPair.signingPublicKey,
        encapsulationPublicKey: encapsulationKeyPair.publicKey,
      }),
      role: "admin",
    },
  ]);
  expect(policy.memberEnvelopes).toHaveLength(1);
  expect(policy.memberEnvelopes[0]).toEqual(
    expect.objectContaining({
      userId: userId,
      memberKeyFingerprint: await toFingerprint(encapsulationKeyPair.publicKey),
    }),
  );
});

test("registerIdentity submits the registration request and persists the local bootstrap", async () => {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const containerId = crypto.randomUUID();
  const { close, execSql } = await createTestExecSql(
    "registration-register-identity-test",
  );
  const logs: string[] = [];
  const errors: unknown[] = [];
  let captured: CapturedRegistrationRequest | null = null;
  const apiClient = {
    registerUser: async (...args: RegisterUserParameters) => {
      captured = captureRegistrationRequest(args);
      return respondToRegistration(args);
    },
  };

  try {
    const response = await registerIdentity({
      acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
      identityTrustDomain: "https://api.example.test",
      apiClient,
      containerId,
      dbClient: execSqlClientFromExecSql(execSql),
      encapsulationKeyPair,
      log: (message) => logs.push(message),
      logError: (message, cause) => errors.push({ message, cause }),
      pinLocalUserIdentity: async () => undefined,
      signingKeyPair,
    });
    const request = expectCapturedRegistration(captured);

    expect(response).not.toBeNull();
    expect(response?.rootContainerId).toBe(containerId);
    expect(response?.challenge).toBe("a".repeat(64));
    expect(request.rootContainerId).toBe(containerId);
    expect(request.acceptedLegalTermsVersion).toBe(LEGAL_TERMS_VERSION);
    expect(request.signingPublicKey).toBe(signingKeyPair.signingPublicKey);
    expect(request.encapsulationPublicKey).toBe(encapsulationKeyPair.publicKey);
    expect(request.initialAdminGroup).not.toHaveProperty("name");
    expect(request.initialMemberGroup).not.toHaveProperty("name");
    expect(request.initialOrganizationPolicy.state.principalType).toBe(
      "organization",
    );
    expect(request.initialOrganizationPolicy.state.principalId).toBe(
      request.organizationId,
    );
    expect(request.initialOrganizationPolicy.projection).toEqual([
      {
        userId: request.userId,
        identityBundleFingerprint: await computeUserIdentityBundleFingerprint({
          identityTrustDomain: "https://api.example.test",
          userId: request.userId,
          signingPublicKey: signingKeyPair.signingPublicKey,
          encapsulationPublicKey: encapsulationKeyPair.publicKey,
        }),
        role: "admin",
      },
    ]);
    expect(
      Reflect.get(request.initialRosterProfileDocument.event, "objectId"),
    ).not.toBe(
      Reflect.get(request.initialRootMetadataDocument.event, "objectId"),
    );
    expect(request.initialRosterProfileContainer.systemSlot).toMatch(
      /^sys_v1_[A-Za-z0-9_-]{43}$/,
    );
    expect(
      Reflect.get(
        request.initialRosterProfileDocument.body as Record<string, unknown>,
        "containerId",
      ),
    ).toBe(
      Reflect.get(
        request.initialRosterProfileContainer.container.event,
        "objectId",
      ),
    );
    expect(
      Reflect.get(
        request.initialOrganizationProfileDocument.body as Record<
          string,
          unknown
        >,
        "containerId",
      ),
    ).toBe(
      Reflect.get(
        request.initialOrganizationMetadataContainer.container.event,
        "objectId",
      ),
    );
    expect(request.initialOrganizationMetadataContainer.systemSlot).toMatch(
      /^sys_v1_[A-Za-z0-9_-]{43}$/,
    );
    // The org metadata container is distinct from the roster profile container,
    // so the founder's private roster PII is not co-located with the org name.
    expect(request.initialOrganizationMetadataContainer.systemSlot).not.toBe(
      request.initialRosterProfileContainer.systemSlot,
    );
    expect(
      Reflect.get(request.initialOrganizationProfileDocument.event, "objectId"),
    ).not.toBe(
      Reflect.get(request.initialRosterProfileDocument.event, "objectId"),
    );
    const adminPolicy = await new PrincipalPolicyBundleRepository(
      execSql,
    ).loadPrincipalPolicyBundle("group", request.initialAdminGroup.groupId);
    const memberPolicy = await new PrincipalPolicyBundleRepository(
      execSql,
    ).loadPrincipalPolicyBundle("group", request.initialMemberGroup.groupId);
    expect(adminPolicy?.currentState.stateHash).toBe(
      await computePrincipalStateHash(
        request.initialAdminGroup.initialGroupPolicy.state,
      ),
    );
    expect(adminPolicy?.currentProjection).toEqual(
      request.initialAdminGroup.initialGroupPolicy.projection,
    );
    expect(memberPolicy?.currentState.stateHash).toBe(
      await computePrincipalStateHash(
        request.initialMemberGroup.initialGroupPolicy.state,
      ),
    );
    expect(memberPolicy?.currentProjection).toEqual(
      request.initialMemberGroup.initialGroupPolicy.projection,
    );

    const containers =
      await sqlContainerContentsPersistence.loadContainers(execSql);
    expect(containers).toHaveLength(3);
    const rootContainerState = containers.find(
      ({ container }) => container.id === containerId,
    );
    const rosterProfileContainerState = containers.find(
      ({ container }) => container.name === "Roster Profiles",
    );
    const organizationMetadataContainerState = containers.find(
      ({ container }) => container.name === "Organization Metadata",
    );
    expect(rootContainerState?.container).toEqual(
      expect.objectContaining({
        id: containerId,
        organizationId: request.organizationId,
        parentId: null,
        metadataDocumentId: response?.rootMetadataDocumentId,
        name: "/",
      }),
    );
    expect(rootContainerState?.record).toEqual(
      expect.objectContaining({
        documentId: response?.rootMetadataDocumentId,
        accessEpoch: response?.rootMetadataAccessEpoch,
        accessStateHash: response?.rootMetadataAccessStateHash,
      }),
    );
    expect(rosterProfileContainerState?.container).toEqual(
      expect.objectContaining({
        metadataDocumentId:
          response?.rosterProfileContainer?.metadataDocument.id,
        name: "Roster Profiles",
        organizationId: request.organizationId,
        parentId: containerId,
        systemSlot: request.initialRosterProfileContainer.systemSlot,
      }),
    );
    expect(organizationMetadataContainerState?.container).toEqual(
      expect.objectContaining({
        metadataDocumentId:
          response?.organizationMetadataContainer?.metadataDocument.id,
        name: "Organization Metadata",
        organizationId: request.organizationId,
        parentId: null,
        systemSlot: request.initialOrganizationMetadataContainer.systemSlot,
      }),
    );
    expect(logs).toEqual([
      "Registering identity...",
      `Key registered (${request.userId})`,
      "Local organization bootstrap persisted",
    ]);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

test("registerIdentity propagates local bootstrap persistence failures", async () => {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const containerId = crypto.randomUUID();
  const persistenceError = new Error("local db unavailable");
  const errors: Array<{ message: string | Error; cause: unknown }> = [];
  let registrationSubmitted = false;
  const apiClient = {
    registerUser: async (...args: RegisterUserParameters) => {
      registrationSubmitted = true;
      return respondToRegistration(args);
    },
  };

  await expect(
    registerIdentity({
      acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
      identityTrustDomain: "https://api.example.test",
      apiClient,
      containerId,
      dbClient: {
        async exec() {
          throw persistenceError;
        },
      },
      encapsulationKeyPair,
      logError: (message, cause) => errors.push({ message, cause }),
      pinLocalUserIdentity: async () => undefined,
      signingKeyPair,
    }),
  ).rejects.toThrow("local db unavailable");

  expect(registrationSubmitted).toBe(true);
  expect(errors).toEqual([
    {
      message: "Failed to persist registration data",
      cause: persistenceError,
    },
  ]);
});

test("registration checks the sign-in before dispatch after preparing its organization", async () => {
  let current = true;
  let submitted = false;
  const pending = registerIdentity({
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
    identityTrustDomain: "https://api.example.test",
    containerId: crypto.randomUUID(),
    apiClient: {
      registerUser: async () => {
        submitted = true;
        return null;
      },
    },
    dbClient: { exec: async () => ({ rows: [] }) },
    encapsulationKeyPair: generateKemSeedAndKeyPair(),
    signingKeyPair: generateSigningSeedAndKeyPair(),
    isIdentityCurrent: () => current,
    pinLocalUserIdentity: async () => {},
  });
  current = false;
  await expect(pending).resolves.toBeNull();
  expect(submitted).toBe(false);
});

test("a registration the API refuses for its legal terms revision says so, and any other failure resolves null", async () => {
  const outdated = {
    code: LEGAL_TERMS_OUTDATED_ERROR_CODE,
    kind: "http",
    status: 409,
  };
  const duplicate = { kind: "http", status: 409 };
  const register = (failures: { before: unknown; after: unknown }) =>
    registerIdentity({
      acceptedLegalTermsVersion: "2000-01-01",
      identityTrustDomain: "https://api.example.test",
      containerId: crypto.randomUUID(),
      apiClient: {
        getRequestFailure: (() => {
          let submitted = false;
          return (request: { method: string; path: string }) => {
            expect(request).toEqual({ method: "POST", path: "/auth/register" });
            const failure = submitted ? failures.after : failures.before;
            submitted = true;
            return failure as typeof outdated | null;
          };
        })(),
        registerUser: async () => null,
      },
      dbClient: { exec: async () => ({ rows: [] }) },
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingKeyPair: generateSigningSeedAndKeyPair(),
      pinLocalUserIdentity: async () => {},
    });

  const refused = register({ before: null, after: outdated });
  await expect(refused).rejects.toBeInstanceOf(LegalTermsOutdatedError);
  await expect(refused).rejects.toMatchObject({
    acceptedLegalTermsVersion: "2000-01-01",
  });
  // A key that is already registered also answers 409, without the code.
  await expect(
    register({ before: null, after: duplicate }),
  ).resolves.toBeNull();
  // A refusal recorded before this request is not this request's.
  await expect(
    register({ before: outdated, after: outdated }),
  ).resolves.toBeNull();
});
