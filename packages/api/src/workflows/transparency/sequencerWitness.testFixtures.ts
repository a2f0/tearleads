import { createHash, createPrivateKey, sign as nodeSign } from "node:crypto";
import {
  createDefaultManagedApiDatabase,
  db,
} from "@tearleads/api-shared/postgres";
import {
  type TransparencyLogStatus,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import { generateSigningKeyPair, toFingerprint } from "@tearleads/crypto";
import { workersFetch } from "../../../test/helpers/workersFetch";
import {
  C2SP_COSIGNATURE_V1_SIG_TYPE,
  C2SP_ED25519_SIG_TYPE,
  computeC2spKeyId,
  reconstructC2spSignedNote,
} from "./c2spNote";
import { sequenceAndSignTransparencyLog } from "./checkpointSigner";
import type {
  TransparencyLogSigningKeyConfig,
  TransparencyLogWitnessPolicyConfig,
  TransparencyWitnessTargetConfig,
} from "./config";
import { enqueuePendingTransparencyLeaves } from "./pendingQueue";
import { runGetTransparencyCheckpointWorkflow } from "./readLog";
import { RFC6962_EMPTY_TREE_HASH } from "./tileEngine";
import type { WitnessFetchFn } from "./witnessClient";
import { witnessTransparencyLogCheckpoint } from "./witnessing";

const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

export interface TestEd25519KeyPair {
  readonly privateKey: ReturnType<typeof createPrivateKey>;
  readonly publicKey: Uint8Array;
  readonly seed: Uint8Array;
}

export function createTestEd25519KeyPair(fillByte: number): TestEd25519KeyPair {
  const seed = new Uint8Array(32).fill(fillByte);
  const privateKey = createPrivateKey({
    format: "der",
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed)]),
    type: "pkcs8",
  });
  const jwk = privateKey.export({ format: "jwk" }) as { readonly x: string };
  return {
    privateKey,
    publicKey: new Uint8Array(Buffer.from(jwk.x, "base64url")),
    seed,
  };
}

export function formatTestC2spVkey(
  keyName: string,
  sigType: number,
  publicKey: Uint8Array,
  overrideKeyIdHex?: string,
): string {
  const keyIdHex =
    overrideKeyIdHex ??
    Buffer.from(computeC2spKeyId(keyName, sigType, publicKey)).toString("hex");
  const material = Buffer.concat([
    Buffer.from([sigType]),
    Buffer.from(publicKey),
  ]).toString("base64");
  return `${keyName}+${keyIdHex}+${material}`;
}

export function signTestC2spCosignatureLine(input: {
  readonly keyPair: TestEd25519KeyPair;
  readonly noteBody: string;
  readonly timestampUnixSeconds: number;
  readonly witnessId: string;
}): string {
  const payload = `cosignature/v1\ntime ${input.timestampUnixSeconds}\n${input.noteBody}`;
  const signature = new Uint8Array(
    nodeSign(null, Buffer.from(payload, "utf8"), input.keyPair.privateKey),
  );
  const keyId = computeC2spKeyId(
    input.witnessId,
    C2SP_COSIGNATURE_V1_SIG_TYPE,
    input.keyPair.publicKey,
  );
  const tsBuf = Buffer.alloc(8);
  tsBuf.writeBigUInt64BE(BigInt(input.timestampUnixSeconds));
  const encoded = Buffer.concat([
    Buffer.from(keyId),
    tsBuf,
    Buffer.from(signature),
  ]).toString("base64");
  return `\u2014 ${input.witnessId} ${encoded}\n`;
}

export interface ProvisionedTestTransparencyLog {
  readonly c2spKeyPair: TestEd25519KeyPair | null;
  readonly c2spLogVkey: string | null;
  readonly logId: string;
  readonly logKeyFingerprint: string;
  readonly mlDsa87Seed: Uint8Array;
  readonly signingKey: TransparencyLogSigningKeyConfig;
}

export async function provisionTestTransparencyLog(
  options: {
    readonly c2spFillByte?: number | null | undefined;
    readonly logId?: string | undefined;
    readonly mlDsaFillByte?: number | undefined;
    readonly prefix?: string | undefined;
    readonly status?: TransparencyLogStatus | undefined;
  } = {},
): Promise<ProvisionedTestTransparencyLog> {
  const logId =
    options.logId ??
    `transparency.tearleads.com/v1/test/${options.prefix ?? "log"}-${crypto.randomUUID()}`;
  const mlDsa87Seed = new Uint8Array(32).fill(options.mlDsaFillByte ?? 0x41);
  const mlDsa = generateSigningKeyPair(mlDsa87Seed);
  const logKeyFingerprint = await toFingerprint(mlDsa.signingPublicKey);
  const c2spKeyPair =
    options.c2spFillByte === null
      ? null
      : createTestEd25519KeyPair(options.c2spFillByte ?? 0x51);
  const c2spLogVkey =
    c2spKeyPair === null
      ? null
      : formatTestC2spVkey(logId, C2SP_ED25519_SIG_TYPE, c2spKeyPair.publicKey);

  await db.insert(transparencyLogs).values({
    c2spLogVkey,
    genesisLogRoot: RFC6962_EMPTY_TREE_HASH,
    genesisTreeSize: 0,
    logId,
    logKeyFingerprint,
    sequencedLogRoot: RFC6962_EMPTY_TREE_HASH,
    sequencedTreeSize: 0,
    signedTreeSize: 0,
    status: options.status ?? "active",
    witnessedTreeSize: 0,
  });

  return {
    c2spKeyPair,
    c2spLogVkey,
    logId,
    logKeyFingerprint,
    mlDsa87Seed,
    signingKey: {
      ...(c2spKeyPair === null ? {} : { c2spEd25519Seed: c2spKeyPair.seed }),
      logId,
      mlDsa87PublicKey: mlDsa.signingPublicKey,
      mlDsa87SecretKey: mlDsa.signingPrivateKey,
    },
  };
}

export function createTestWitnessTarget(
  witnessId: string,
  fillByte: number,
): {
  readonly keyPair: TestEd25519KeyPair;
  readonly target: TransparencyWitnessTargetConfig;
  readonly vkey: string;
} {
  const keyPair = createTestEd25519KeyPair(fillByte);
  const vkey = formatTestC2spVkey(
    witnessId,
    C2SP_COSIGNATURE_V1_SIG_TYPE,
    keyPair.publicKey,
  );
  return {
    keyPair,
    target: {
      ed25519PublicKey: keyPair.publicKey,
      submissionUrl: `https://${witnessId}`,
      witnessId,
    },
    vkey,
  };
}

export function digestTag(label: string): string {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

export function testDocManifestLeaf(input: {
  readonly docId: string;
  readonly epoch: number;
  readonly hashLabel: string;
  readonly orgId: string;
  readonly prevHashLabel?: string | null | undefined;
}) {
  return {
    epoch: input.epoch,
    leafKind: "access_manifest_head" as const,
    manifestHash: digestTag(input.hashLabel),
    objectId: input.docId,
    objectKind: "document" as const,
    organizationId: input.orgId,
    prevHash:
      input.prevHashLabel === undefined || input.prevHashLabel === null
        ? null
        : digestTag(input.prevHashLabel),
  };
}

export function testDocManifestChain(input: {
  readonly docId: string;
  readonly endEpoch: number;
  readonly labelPrefix: string;
  readonly orgId: string;
  readonly startEpoch?: number | undefined;
}) {
  const start = input.startEpoch ?? 1;
  const leaves = [];
  for (let epoch = start; epoch <= input.endEpoch; epoch += 1) {
    leaves.push(
      testDocManifestLeaf({
        docId: input.docId,
        epoch,
        hashLabel: `${input.labelPrefix}-${epoch}`,
        orgId: input.orgId,
        prevHashLabel: epoch === 1 ? null : `${input.labelPrefix}-${epoch - 1}`,
      }),
    );
  }
  return leaves;
}

export function testDekLeaf(input: {
  readonly docId: string;
  readonly epoch?: number | undefined;
  readonly label: string;
  readonly linkSetManifestHashLabel: string;
  readonly orgId: string;
}) {
  return {
    bundleHash: digestTag(`${input.label}-bundle`),
    contentKeyCommitment: digestTag(`${input.label}-ckc`),
    contentKeyEpoch: input.epoch ?? 1,
    documentId: input.docId,
    leafKind: "document_content_key_bundle" as const,
    linkSetManifestHash: digestTag(input.linkSetManifestHashLabel),
    organizationId: input.orgId,
    prevHash: null,
  };
}

export function wrapWorkersFetch(fn: WitnessFetchFn): WitnessFetchFn {
  const checked = workersFetch((url, init) => fn(String(url), init ?? {}));
  return checked as unknown as WitnessFetchFn;
}

export async function loadSignedC2spNoteForTest(
  provisioned: ProvisionedTestTransparencyLog,
) {
  const checkpoint = await runGetTransparencyCheckpointWorkflow(
    db,
    provisioned.logId,
  );
  if (!checkpoint.signedCheckpoint || !provisioned.c2spLogVkey) {
    throw new Error("expected signed checkpoint and c2spLogVkey");
  }
  const reconstructed = reconstructC2spSignedNote(
    checkpoint.signedCheckpoint,
    provisioned.c2spLogVkey,
  );
  return {
    noteBody: reconstructed.noteBody,
    signedCheckpoint: checkpoint.signedCheckpoint,
    signedNote: reconstructed.signedNote,
  };
}

export function cosignWitnessResponse(input: {
  readonly keyPair: TestEd25519KeyPair;
  readonly noteBody: string;
  readonly timestampUnixSeconds: number;
  readonly witnessId: string;
}): Response {
  return new Response(signTestC2spCosignatureLine(input), { status: 200 });
}

export function makeTestTransparencyProvisionEnv(input: {
  readonly c2spSeedByte?: number | undefined;
  readonly logId: string;
  readonly mlDsaSeedByte: number;
  readonly witnessId?: string | undefined;
  readonly witnessSeedByte?: number | undefined;
}): {
  readonly env: NodeJS.ProcessEnv;
  readonly witness: ReturnType<typeof createTestWitnessTarget>;
} {
  const entry = {
    c2spEd25519SeedBase64: Buffer.alloc(
      32,
      input.c2spSeedByte ?? 0x82,
    ).toString("base64"),
    logId: input.logId,
    mlDsa87SeedBase64: Buffer.alloc(32, input.mlDsaSeedByte).toString("base64"),
  };
  const witness = createTestWitnessTarget(
    input.witnessId ?? "witness.provision.test/v1",
    input.witnessSeedByte ?? 0xa1,
  );
  return {
    env: {
      TRANSPARENCY_ACTIVE_LOG_ID: input.logId,
      TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([entry]),
      TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify([
        {
          logId: input.logId,
          maxColludingFaults: 0,
          requiredWitnesses: 1,
          witnesses: [
            {
              submissionUrl: witness.target.submissionUrl,
              vkey: witness.vkey,
            },
          ],
        },
      ]),
    },
    witness,
  };
}

export async function withFreshMigratedTransparencyDb<T>(
  run: (
    database: ReturnType<typeof createDefaultManagedApiDatabase>["db"],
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

export function createTestWitnessPolicy(input: {
  readonly logId: string;
  readonly maxColludingFaults?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly requiredWitnesses?: number | undefined;
  readonly witnesses: readonly TransparencyWitnessTargetConfig[];
}): TransparencyLogWitnessPolicyConfig {
  return {
    logId: input.logId,
    maxColludingFaults: input.maxColludingFaults ?? 0,
    requestTimeoutMs: input.requestTimeoutMs ?? 5_000,
    requiredWitnesses: input.requiredWitnesses ?? input.witnesses.length,
    witnesses: input.witnesses,
  };
}

export async function provisionAndSequenceSingleManifestLog(input: {
  readonly c2spFillByte: number;
  readonly hashLabel: string;
  readonly now?: Date | undefined;
  readonly prefix: string;
}): Promise<{
  readonly docId: string;
  readonly orgId: string;
  readonly provisioned: ProvisionedTestTransparencyLog;
}> {
  const provisioned = await provisionTestTransparencyLog({
    c2spFillByte: input.c2spFillByte,
    prefix: input.prefix,
  });
  const orgId = crypto.randomUUID();
  const docId = crypto.randomUUID();
  await enqueuePendingTransparencyLeaves(db, {
    leaves: [
      testDocManifestLeaf({
        docId,
        epoch: 1,
        hashLabel: input.hashLabel,
        orgId,
      }),
    ],
    logId: provisioned.logId,
  });
  await sequenceAndSignTransparencyLog(db, {
    logId: provisioned.logId,
    ...(input.now === undefined ? {} : { now: input.now }),
    signingKey: provisioned.signingKey,
  });
  return { docId, orgId, provisioned };
}

export async function witnessCurrentFrontierForTest(
  provisioned: ProvisionedTestTransparencyLog,
  witness: ReturnType<typeof createTestWitnessTarget>,
  now: Date,
) {
  const { noteBody } = await loadSignedC2spNoteForTest(provisioned);
  const res = await witnessTransparencyLogCheckpoint(db, {
    fetchFn: wrapWorkersFetch(async () =>
      cosignWitnessResponse({
        keyPair: witness.keyPair,
        noteBody,
        timestampUnixSeconds: Math.floor(now.getTime() / 1000),
        witnessId: witness.target.witnessId,
      }),
    ),
    logId: provisioned.logId,
    now,
    policy: createTestWitnessPolicy({
      logId: provisioned.logId,
      witnesses: [witness.target],
    }),
  });
  if (res.status !== "witnessed") {
    throw new Error(`expected witnessed status, got ${res.status}`);
  }
  return res;
}
