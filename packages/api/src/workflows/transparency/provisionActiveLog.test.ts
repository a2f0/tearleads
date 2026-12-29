import { describe, expect, test } from "bun:test";
import { createDefaultManagedApiDatabase } from "@tearleads/api-shared/postgres";
import {
  organizations,
  transparencyLogs,
  users,
} from "@tearleads/api-shared/schema";
import { generateSigningKeyPair } from "@tearleads/crypto";
import { signTransparencyCheckpoint } from "@tearleads/crypto/transparency";
import { TransparencyCheckpointResponseSchema } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  deriveC2spLogVkeyFromSeed,
  reconstructC2spSignedNote,
} from "./c2spNote";
import {
  ensureActiveTransparencyLog,
  ensureActiveTransparencyLogFromEnv,
  freezeActiveTransparencyLogs,
} from "./provisionActiveLog";
import { createTestEd25519KeyPair } from "./sequencerWitness.testFixtures";
import { RFC6962_EMPTY_TREE_HASH } from "./tileEngine";

function makeSigningEnv(input: {
  readonly c2spSeedByte?: number | undefined;
  readonly logId: string;
  readonly mlDsaSeedByte: number;
}): NodeJS.ProcessEnv {
  const entry = {
    ...(input.c2spSeedByte === undefined
      ? {}
      : {
          c2spEd25519SeedBase64: Buffer.alloc(32, input.c2spSeedByte).toString(
            "base64",
          ),
        }),
    logId: input.logId,
    mlDsa87SeedBase64: Buffer.alloc(32, input.mlDsaSeedByte).toString("base64"),
  };
  return {
    TRANSPARENCY_ACTIVE_LOG_ID: input.logId,
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([entry]),
  };
}

async function withFreshMigratedDb<T>(
  run: (
    db: ReturnType<typeof createDefaultManagedApiDatabase>["db"],
  ) => Promise<T>,
): Promise<T> {
  const managed = createDefaultManagedApiDatabase({ API_DATABASE: "memory" });
  try {
    await managed.migrate();
    return await run(managed.db);
  } finally {
    await managed.close();
  }
}

describe("ensureActiveTransparencyLog", () => {
  test("creates a greenfield active log on an empty DB matching Rust C2SP signing and verifies idempotently", async () => {
    await withFreshMigratedDb(async (isolatedDb) => {
      const logId = "transparency.tearleads.com/v1/test/greenfield";
      const env = makeSigningEnv({
        c2spSeedByte: 0x62,
        logId,
        mlDsaSeedByte: 0x61,
      });

      const created = await ensureActiveTransparencyLogFromEnv(isolatedDb, env);
      if (!created) {
        throw new Error("expected active transparency log to be created");
      }
      expect(created.status).toBe("created");
      expect(created.c2spLogVkey).toStartWith(`${logId}+`);

      const mlDsa = generateSigningKeyPair(new Uint8Array(32).fill(0x61));
      const ed25519Seed = new Uint8Array(32).fill(0x62);
      const rustSigned = await signTransparencyCheckpoint({
        c2spEd25519Seed: ed25519Seed,
        issuedAt: "2026-12-29T12:00:00.000Z",
        logId,
        logMlDsa87PublicKey: mlDsa.signingPublicKey,
        logMlDsa87SecretKey: mlDsa.signingPrivateKey,
        logRoot: RFC6962_EMPTY_TREE_HASH,
        treeSize: 0,
      });
      const parsedCp = TransparencyCheckpointResponseSchema.parse(
        JSON.parse(rustSigned.checkpointJson),
      );
      const reconstructed = reconstructC2spSignedNote(
        parsedCp,
        created.c2spLogVkey ?? "",
      );
      expect(reconstructed.signedNote).toBe(rustSigned.c2spSignedNote ?? "");

      const verified = await ensureActiveTransparencyLogFromEnv(
        isolatedDb,
        env,
      );
      expect(verified).toEqual({ ...created, status: "verified" });
    });
  });

  test("refuses non-active status, key mismatches, and auto-creating a second logId without a genesis snapshot", async () => {
    await withFreshMigratedDb(async (isolatedDb) => {
      const logId = "transparency.tearleads.com/v1/test/refuse-1";
      const env = makeSigningEnv({
        c2spSeedByte: 0x72,
        logId,
        mlDsaSeedByte: 0x71,
      });
      await ensureActiveTransparencyLogFromEnv(isolatedDb, env);

      await expect(
        ensureActiveTransparencyLogFromEnv(
          isolatedDb,
          makeSigningEnv({
            c2spSeedByte: 0x73,
            logId: "transparency.tearleads.com/v1/test/refuse-2",
            mlDsaSeedByte: 0x74,
          }),
        ),
      ).rejects.toThrow("genesis snapshot with sourceCheckpoint");

      await expect(
        ensureActiveTransparencyLogFromEnv(
          isolatedDb,
          makeSigningEnv({ c2spSeedByte: 0x72, logId, mlDsaSeedByte: 0x99 }),
        ),
      ).rejects.toThrow("ML-DSA-87 key fingerprint");

      await expect(
        ensureActiveTransparencyLogFromEnv(
          isolatedDb,
          makeSigningEnv({ c2spSeedByte: 0x98, logId, mlDsaSeedByte: 0x71 }),
        ),
      ).rejects.toThrow("c2spLogVkey");

      await isolatedDb
        .update(transparencyLogs)
        .set({ status: "retired" })
        .where(eq(transparencyLogs.logId, logId));

      await expect(
        ensureActiveTransparencyLogFromEnv(isolatedDb, env),
      ).rejects.toThrow("status 'retired'");
    });
  });

  test("freezeActiveTransparencyLogs freezes active rows so opt-out prevents silent re-enablement", async () => {
    await withFreshMigratedDb(async (isolatedDb) => {
      const logId = "transparency.tearleads.com/v1/test/opt-out";
      const env = makeSigningEnv({
        c2spSeedByte: 0x77,
        logId,
        mlDsaSeedByte: 0x76,
      });
      await ensureActiveTransparencyLogFromEnv(isolatedDb, env);
      expect(await freezeActiveTransparencyLogs(isolatedDb)).toEqual([logId]);
      await expect(
        ensureActiveTransparencyLogFromEnv(isolatedDb, env),
      ).rejects.toThrow("status 'frozen'");
    });
  });

  test("refuses auto-provisioning at tree size 0 on a populated database (existing users or organizations)", async () => {
    await withFreshMigratedDb(async (isolatedDb) => {
      const orgId = crypto.randomUUID();
      await isolatedDb.insert(organizations).values({
        adminGroupId: crypto.randomUUID(),
        id: orgId,
        memberGroupId: crypto.randomUUID(),
        rootContainerId: crypto.randomUUID(),
      });
      await expect(
        ensureActiveTransparencyLogFromEnv(
          isolatedDb,
          makeSigningEnv({
            logId: "transparency.tearleads.com/v1/test/populated-org",
            mlDsaSeedByte: 0x83,
          }),
        ),
      ).rejects.toThrow("populated database (organizations exist)");

      await isolatedDb.insert(users).values({
        defaultOrganizationId: orgId,
        encapsulationKeyFingerprint: "b".repeat(64),
        encapsulationPublicKey: "pk",
        fingerprint: "a".repeat(64),
        id: crypto.randomUUID(),
        signingPublicKey: "spk",
      });
      await expect(
        ensureActiveTransparencyLogFromEnv(
          isolatedDb,
          makeSigningEnv({
            logId: "transparency.tearleads.com/v1/test/populated-user",
            mlDsaSeedByte: 0x84,
          }),
        ),
      ).rejects.toThrow("populated database (users exist)");
    });
  });

  test("refuses witness policy that reuses the log's own C2SP Ed25519 key", async () => {
    await withFreshMigratedDb(async (isolatedDb) => {
      const logId = "transparency.tearleads.com/v1/test/wit-reuse";
      const mlDsa = generateSigningKeyPair(new Uint8Array(32).fill(0x81));
      const ed = createTestEd25519KeyPair(0x82);
      const derived = deriveC2spLogVkeyFromSeed(logId, ed.seed);
      expect(Buffer.from(derived.publicKey)).toEqual(Buffer.from(ed.publicKey));

      await expect(
        ensureActiveTransparencyLog(isolatedDb, {
          logId,
          signingKey: {
            c2spEd25519Seed: ed.seed,
            logId,
            mlDsa87PublicKey: mlDsa.signingPublicKey,
            mlDsa87SecretKey: mlDsa.signingPrivateKey,
          },
          witnessPolicy: {
            logId,
            maxColludingFaults: 0,
            requestTimeoutMs: 5000,
            requiredWitnesses: 1,
            witnesses: [
              {
                ed25519PublicKey: ed.publicKey,
                submissionUrl: "https://witness.example/v1",
                witnessId: "witness.example/v1",
              },
            ],
          },
        }),
      ).rejects.toThrow("reuse the log's C2SP Ed25519 key");
    });
  });
});
