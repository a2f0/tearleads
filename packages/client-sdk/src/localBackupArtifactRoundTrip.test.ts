import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  parseArtifactSigner,
  toFingerprint,
} from "@tearleads/crypto";
import { createNativeTestExecSql } from "@tearleads/test-utils";
import type { CreateOrganizationRequest } from "@tearleads/validators/request";
import { seedTestUserDeviceEnrollment } from "../test/helpers/data/seedUserDeviceEnrollment";
import {
  createBackupPayload,
  decodeBackupPayload,
  encodeBackupPayload,
  restoreBackupPayload,
} from "../test/helpers/workflows/localBackupTestHelper";
import { unexpectedSecurityIncidents } from "../test/helpers/workflows/unexpectedSecurityIncidents";
import {
  type AuthoredPrincipalMutation,
  createMemoryBlobStore,
  PrincipalMutationOutcomeUnknownError,
  readJournaledPrincipalMutation,
  submitJournaledPrincipalMutation,
  Tearleads,
  type TearleadsOptions,
} from "./index";
import type { ExecSql } from "./sqlite";
import { readBackupDatabase } from "./workflows/backup/backupDatabase";

async function attemptProvisioning(
  input: { identity: TearleadsOptions["identity"]; userId: string },
  execSql: ExecSql,
  requests: CreateOrganizationRequest[],
) {
  const sdk = new Tearleads({
    apiBaseUrl: "https://api.example.test",
    blobStore: createMemoryBlobStore(),
    database: {
      client: {
        async exec({ sql, bind, rowMode }) {
          return {
            rows: await execSql(sql, bind, rowMode ? { rowMode } : undefined),
          };
        },
      },
    },
    identity: input.identity,
    identityProvisioning: "manual",
    online: false,
    logger: { log() {}, logError() {} },
  });
  try {
    const client: unknown = Reflect.get(sdk, "apiClient");
    if (!client || typeof client !== "object")
      throw new Error("Missing API client");
    const disconnected = new Error("Disconnected after dispatch");
    Reflect.set(
      client,
      "createOrganizationResult",
      async (request: CreateOrganizationRequest) => {
        requests.push(request);
        throw disconnected;
      },
    );
    sdk.session.setContext({ userId: input.userId });
    if (sdk.identity.signingKeyPair && sdk.identity.encapsulationKeyPair) {
      await seedTestUserDeviceEnrollment(execSql, {
        encapsulationKeyPair: sdk.identity.encapsulationKeyPair,
        signingKeyPair: sdk.identity.signingKeyPair,
        userId: input.userId,
      });
    }
    // Calls buildOrganizationProvisioningArtifacts and the real durable-attempt
    // serializer; the disconnected transport retains the complete saved row.
    await expect(
      sdk.session.createOrganization({
        organizationProfileName: "Backup round trip",
        rosterProfileNickname: "Founder",
      }),
    ).rejects.toBe(disconnected);
  } finally {
    sdk.dispose();
  }
}

async function createPendingProvisioning(execSql: ExecSql) {
  const requests: CreateOrganizationRequest[] = [];
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const input = {
    userId: crypto.randomUUID(),
    identity: {
      signingKeyPair,
      signingFingerprint: await toFingerprint(signingKeyPair.signingPublicKey),
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
    },
  };
  await attemptProvisioning(input, execSql, requests);
  expect(requests).toHaveLength(1);
  const request = requests[0];
  if (!request) throw new Error("Provisioning never reached the transport");
  return { input, request, requests };
}

async function encryptedRoundTrip(source: ExecSql, target: ExecSql) {
  const blobStore = createMemoryBlobStore();
  const payload = await createBackupPayload({
    blobStore,
    execSql: source,
    databaseId: null,
    signingFingerprint: null,
  });
  const bytes = await encodeBackupPayload({
    payload,
    password: "artifact-round-trip",
  });
  await restoreBackupPayload({
    blobStore,
    execSql: target,
    payload: await decodeBackupPayload({
      bytes,
      password: "artifact-round-trip",
    }),
    securityIncidents: unexpectedSecurityIncidents,
  });
}

test("real provisioning artifacts survive encrypted backup and durable retry", async () => {
  const source = createNativeTestExecSql();
  const target = createNativeTestExecSql();
  try {
    const { input, request, requests } = await createPendingProvisioning(
      source.execSql,
    );
    const before = await readBackupDatabase({ execSql: source.execSql });
    const rows = before.tables.find(
      (table) => table.name === "organization_provisioning_attempts",
    )?.rows;
    expect(rows).toHaveLength(1);
    const { identity_bundle_format: format, serialized_artifacts: artifacts } =
      rows?.[0] ?? {};
    expect(format).toBe(1);
    expect(artifacts).toContain("__tearleadsProvisioningBytes");
    await encryptedRoundTrip(source.execSql, target.execSql);
    const restored = await readBackupDatabase({ execSql: target.execSql });
    expect(
      restored.tables.find(
        (table) => table.name === "organization_provisioning_attempts",
      )?.rows,
    ).toHaveLength(1);
    expect(restored).toEqual(before);
    await attemptProvisioning(input, target.execSql, requests);
    expect(requests).toEqual([request, request]);
    expect(await readBackupDatabase({ execSql: target.execSql })).toEqual(
      before,
    );
  } finally {
    source.close();
    target.close();
  }
});

test("real compound journal output survives encrypted backup and authentication", async () => {
  const source = createNativeTestExecSql();
  const target = createNativeTestExecSql();
  try {
    const { input, request } = await createPendingProvisioning(source.execSql);
    // Use all three independently signed builder policies, not shape-only
    // projections. The real journal signs, serializes and persists this body.
    const mutation: AuthoredPrincipalMutation = {
      kind: "compound",
      groupId: request.initialAdminGroup.groupId,
      request: {
        groupPolicy: request.initialAdminGroup.initialGroupPolicy,
        memberPolicy: request.initialMemberGroup.initialGroupPolicy,
        organizationPolicy: request.initialOrganizationPolicy,
      },
    };
    const parsedSigner = parseArtifactSigner(
      request.initialOrganizationPolicy.state.signerDeviceId,
    );
    const context = {
      scope: {
        deviceSigner:
          parsedSigner.kind === "device"
            ? {
                deviceId: parsedSigner.deviceId,
                fingerprint:
                  request.initialOrganizationPolicy.state
                    .signerUserKeyFingerprint,
              }
            : null,
        identityTrustDomain: "https://api.example.test",
        organizationId: request.organizationId,
        userId: input.userId,
        signingFingerprint: input.identity.signingFingerprint,
      },
      signingKeyPair: input.identity.signingKeyPair,
      stillCurrent: () => true,
    };
    const submitted: AuthoredPrincipalMutation[] = [];
    await expect(
      submitJournaledPrincipalMutation({
        ...context,
        execSql: source.execSql,
        mutation,
        async submit(value) {
          submitted.push(value);
          throw new Error("Disconnected after dispatch");
        },
      }),
    ).rejects.toBeInstanceOf(PrincipalMutationOutcomeUnknownError);
    expect(submitted).toEqual([mutation]);
    const before = await readBackupDatabase({ execSql: source.execSql });
    const rows = before.tables.find(
      (table) => table.name === "principal_mutation_journal",
    )?.rows;
    expect(rows).toHaveLength(1);
    const { identity_bundle_format: format, serialized_request: serialized } =
      rows?.[0] ?? {};
    expect(format).toBe(1);
    expect(JSON.parse(String(serialized))).toEqual(mutation);
    await encryptedRoundTrip(source.execSql, target.execSql);
    const restored = await readBackupDatabase({ execSql: target.execSql });
    expect(
      restored.tables.find(
        (table) => table.name === "principal_mutation_journal",
      )?.rows,
    ).toHaveLength(1);
    expect(restored).toEqual(before);
    expect(
      await readJournaledPrincipalMutation({
        ...context,
        execSql: target.execSql,
      }),
    ).toEqual(mutation);
    expect(await readBackupDatabase({ execSql: target.execSql })).toEqual(
      before,
    );
  } finally {
    source.close();
    target.close();
  }
});
