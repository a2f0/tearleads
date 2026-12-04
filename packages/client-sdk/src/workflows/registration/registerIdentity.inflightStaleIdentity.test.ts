import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { LEGAL_TERMS_VERSION } from "@tearleads/validators/legalTerms";
import { execSqlClientFromExecSql } from "../../../test/helpers/data/execSqlClient";
import { respondToRegistration } from "../../../test/helpers/data/organizationProvisioningResponder";
import { sqlContainerContentsPersistence } from "../../data/persistence/container-contents/containerContentsPersistence";
import { sqlDocumentsPersistence } from "../../data/persistence/documents/documentsPersistence";
import { PrincipalPolicyBundleRepository } from "../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import {
  createExecSql,
  runSerializedSqlMutation,
} from "../../data/sqlite/sqlSchema";
import { getOrganizationProfileDocumentLocalId } from "../organizations/organizationProfile";
import { type RegistrationApi, registerIdentity } from "./registerIdentity";

test("registration persists nothing when the identity goes stale in-flight", async () => {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const { close, execSql } = await createTestExecSql(
    "registration-inflight-stale-identity",
  );
  let capturedRootContainerId: string | null = null;
  let capturedOrganizationId: string | null = null;
  const apiClient: RegistrationApi = {
    async registerUser(...args) {
      capturedOrganizationId = args[1];
      capturedRootContainerId = args[2];
      return respondToRegistration(args);
    },
  };

  let releaseHold = () => {};
  try {
    const client = execSqlClientFromExecSql(execSql);
    // Genuinely hold the mutation queue the bootstrap persist serializes on,
    // so the registration reaches the queue and waits behind a mutation that
    // is still running — the window the in-mutex currency check guards.
    const workflowExecSql = createExecSql(client);
    const held = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let holdEntered!: () => void;
    const holdStarted = new Promise<void>((resolve) => {
      holdEntered = resolve;
    });
    const holding = runSerializedSqlMutation(workflowExecSql, async () => {
      holdEntered();
      await held;
    });
    await holdStarted;

    let identityCurrent = true;
    let identityProbes = 0;
    let persistQueued!: () => void;
    const persistEntersQueue = new Promise<void>((resolve) => {
      persistQueued = resolve;
    });
    const registration = registerIdentity({
      acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
      identityTrustDomain: "https://api.example.test",
      apiClient,
      containerId: crypto.randomUUID(),
      dbClient: client,
      documentProjectors: [],
      encapsulationKeyPair,
      isIdentityCurrent: () => {
        identityProbes += 1;
        return identityCurrent;
      },
      onPersistQueued: persistQueued,
      organizationProfileName: "Acme Corp",
      pinLocalUserIdentity: async () => undefined,
      signingKeyPair,
    });

    // The signal fires synchronously with the persist joining the mutation
    // queue, so past this await the persist is deterministically waiting
    // behind the held mutation — the window the in-mutex guard exists for.
    await persistEntersQueue;
    // Registration also checks currency before pinning the confirmed user;
    // only the probes from here on belong to the queued persist.
    const probesBeforeQueueHead = identityProbes;
    // The identity is replaced while the persist waits, then the queue frees.
    identityCurrent = false;
    releaseHold();
    await holding;
    await registration;
    expect(identityProbes - probesBeforeQueueHead).toBe(1);

    // The remote organization exists, but no stale bootstrap row may reach
    // the local database the replacement identity now owns.
    await expect(registration).resolves.not.toBeNull();
    if (!capturedRootContainerId || !capturedOrganizationId) {
      throw new Error("Expected captured registration request");
    }
    await expect(
      sqlContainerContentsPersistence.containerExists(
        execSql,
        capturedRootContainerId,
      ),
    ).resolves.toBe(false);
    await expect(
      new PrincipalPolicyBundleRepository(execSql).loadPrincipalPolicyBundle(
        "organization",
        capturedOrganizationId,
      ),
    ).resolves.toBeNull();
    await expect(
      sqlDocumentsPersistence.loadDocument(
        execSql,
        getOrganizationProfileDocumentLocalId({
          organizationId: capturedOrganizationId,
        }),
      ),
    ).resolves.toBeNull();
  } finally {
    releaseHold();
    close();
  }
});

test("a mid-sequence identity switch rolls the whole bootstrap back", async () => {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const { close, execSql } = await createTestExecSql(
    "registration-midsequence-stale-identity",
  );
  let capturedRootContainerId: string | null = null;
  let capturedOrganizationId: string | null = null;
  const apiClient: RegistrationApi = {
    async registerUser(...args) {
      capturedOrganizationId = args[1];
      capturedRootContainerId = args[2];
      return respondToRegistration(args);
    },
  };

  try {
    // Allow entry into the queued persist, then retire its owner at the
    // transaction's commit check after the bootstrap writes have executed.
    let queued = false;
    let persistProbes = 0;
    const response = await registerIdentity({
      acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
      identityTrustDomain: "https://api.example.test",
      apiClient,
      containerId: crypto.randomUUID(),
      dbClient: execSqlClientFromExecSql(execSql),
      documentProjectors: [],
      encapsulationKeyPair,
      onPersistQueued: () => {
        queued = true;
      },
      isIdentityCurrent: () => !queued || ++persistProbes === 1,
      organizationProfileName: "Acme Corp",
      pinLocalUserIdentity: async () => undefined,
      signingKeyPair,
    });
    expect(response).not.toBeNull();
    expect(persistProbes).toBe(2);
    if (!capturedRootContainerId || !capturedOrganizationId) {
      throw new Error("Expected captured registration request");
    }

    await expect(
      sqlContainerContentsPersistence.containerExists(
        execSql,
        capturedRootContainerId,
      ),
    ).resolves.toBe(false);
    await expect(
      new PrincipalPolicyBundleRepository(execSql).loadPrincipalPolicyBundle(
        "organization",
        capturedOrganizationId,
      ),
    ).resolves.toBeNull();
    await expect(
      sqlDocumentsPersistence.loadDocument(
        execSql,
        getOrganizationProfileDocumentLocalId({
          organizationId: capturedOrganizationId,
        }),
      ),
    ).resolves.toBeNull();
  } finally {
    close();
  }
});

test("registration skips onDeviceEnrolled when the identity goes stale after saving device enrollment", async () => {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const { close, execSql } = await createTestExecSql(
    "registration-stale-before-on-device-enrolled",
  );
  const apiClient: RegistrationApi = {
    async registerUser(...args) {
      return respondToRegistration(args);
    },
  };
  try {
    const client = execSqlClientFromExecSql(execSql);
    let sawEnrollmentInsert = false;
    let enrollmentCommitted = false;
    let enrolledCalled = 0;
    const wrappedClient: typeof client = {
      async exec(request) {
        const result = await client.exec(request);
        if (
          request.sql.toLowerCase().includes("insert into") &&
          request.sql.includes("user_device_enrollments")
        ) {
          sawEnrollmentInsert = true;
        } else if (
          sawEnrollmentInsert &&
          request.sql.trim().toUpperCase() === "COMMIT"
        ) {
          enrollmentCommitted = true;
        }
        return result;
      },
    };
    const response = await registerIdentity({
      acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
      apiClient,
      containerId: crypto.randomUUID(),
      dbClient: wrappedClient,
      documentProjectors: [],
      encapsulationKeyPair,
      identityTrustDomain: "https://api.example.test",
      isIdentityCurrent: () => !enrollmentCommitted,
      onDeviceEnrolled: () => {
        enrolledCalled += 1;
      },
      organizationProfileName: "Acme Corp",
      pinLocalUserIdentity: async () => undefined,
      signingKeyPair,
    });
    expect(response).not.toBeNull();
    expect(enrollmentCommitted).toBe(true);
    expect(enrolledCalled).toBe(0);
  } finally {
    close();
  }
});
