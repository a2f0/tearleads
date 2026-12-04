import { expect, test } from "bun:test";
import {
  createUserKeyEpochSecret,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { execDatabaseStatement } from "@tearleads/sqlite-worker/load-sqlite3";
import { initTestSqliteDatabase } from "@tearleads/test-utils";
import type { CreateOrganizationRequest } from "@tearleads/validators/request";
import { USER_KEY_EPOCH_STALE_ERROR_CODE } from "@tearleads/validators/response";
import { respondToOrganizationProvisioning } from "../../../../test/helpers/data/organizationProvisioningResponder";
import { seedTestUserDeviceEnrollment } from "../../../../test/helpers/data/seedUserDeviceEnrollment";
import {
  createExecSql,
  type ExecSqlClientLike,
  type SqlArrayRow,
  type SqlRow,
} from "../../../data/sqlite/sqlSchema";
import {
  loadUserDeviceEnrollment,
  saveUserDeviceEnrollment,
} from "../../../data/trustedUserIdentity";
import { createOrganization } from "./createOrganization";

test("createOrganization refreshes the user encryption key and retries after 409 user_key_epoch_stale", async () => {
  const db = await initTestSqliteDatabase({
    dbName: `/${crypto.randomUUID()}.db`,
    cipher: "chacha20",
    key: "org-create-stale-epoch",
  });
  const dbClient: ExecSqlClientLike = {
    exec: async (options) => ({
      rows: execDatabaseStatement(db, options) as Array<SqlRow | SqlArrayRow>,
    }),
  };
  const execSql = createExecSql(dbClient);
  const identityTrustDomain = "https://api.example.test";
  const creator = {
    encapsulationKeyPair: generateKemSeedAndKeyPair(),
    signingKeyPair: generateSigningSeedAndKeyPair(),
    userId: crypto.randomUUID(),
  };

  try {
    await seedTestUserDeviceEnrollment(execSql, {
      ...creator,
      identityTrustDomain,
    });

    const requests: CreateOrganizationRequest[] = [];
    let refreshCount = 0;

    const result = await createOrganization({
      identityTrustDomain,
      ...creator,
      apiClient: {
        createOrganization: async () => {
          throw new Error("expected createOrganizationResult to be used");
        },
        createOrganizationResult: async (request) => {
          requests.push(request);
          if (requests.length === 1) {
            return {
              ok: false,
              kind: "http",
              method: "POST",
              path: "/organizations",
              report: () => undefined,
              status: 409,
              statusText: "Conflict",
              code: USER_KEY_EPOCH_STALE_ERROR_CODE,
              message: "Organization provisioning user key epoch is stale",
            };
          }
          return {
            ok: true,
            data: await respondToOrganizationProvisioning(request),
          };
        },
      },
      dbClient,
      execSql,
      organizationProfileName: "Refreshed Org",
      refreshUserEncryptionKey: async () => {
        refreshCount += 1;
        const current = await loadUserDeviceEnrollment(execSql, {
          identityTrustDomain,
          userId: creator.userId,
        });
        if (current?.status !== "enrolled") {
          throw new Error("expected seeded enrollment");
        }
        await saveUserDeviceEnrollment(
          execSql,
          { identityTrustDomain, userId: creator.userId },
          {
            ...current,
            checkpoint: {
              ...current.checkpoint,
              version: current.checkpoint.version + 1,
              stateHash: "e".repeat(64),
            },
            keyEpochSecrets: [
              ...current.keyEpochSecrets,
              createUserKeyEpochSecret(),
            ],
          },
          () => undefined,
        );
      },
      logError: () => {},
    });

    expect(refreshCount).toBe(1);
    expect(requests).toHaveLength(2);
    expect(
      requests[0]?.initialOrganizationPolicy.memberEnvelopes[0]?.userKeyEpoch,
    ).toBe(1);
    expect(
      requests[1]?.initialOrganizationPolicy.memberEnvelopes[0]?.userKeyEpoch,
    ).toBe(2);
    expect(
      requests[1]?.initialOrganizationPolicy.memberEnvelopes[0]
        ?.userDeviceStateHash,
    ).toBe("e".repeat(64));
    expect(result?.organizationId).toBe(requests[1]?.organizationId ?? "");
  } finally {
    db.close();
  }
});
