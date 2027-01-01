import { db } from "@tearleads/api-shared/postgres";
import { accessEvents } from "@tearleads/api-shared/schema";
import { and, eq } from "drizzle-orm";
import type { PublishedRealtimeEvent } from "../../../src/realtime/publishedRealtimeEvents";
import {
  type ApiServiceRuntime,
  getDefaultApiServiceRuntime,
} from "../../../src/services/runtime";
import { prepareCanonicalTransparencyLeaf } from "../../../src/workflows/transparency/leafValidate";
import type { ProvisionedTestTransparencyLog } from "../../../src/workflows/transparency/sequencerWitness.testFixtures";

export const TRANSPARENCY_TEST_LOG_KEY_FP = "1".repeat(64);
export const TRANSPARENCY_TEST_ISSUED_AT = "2026-12-29T00:00:00.000Z";

export function makeSignedTestCheckpoint(
  logId: string,
  treeSize: number,
  logRoot: string,
) {
  return {
    c2spNoteSignature: "c2sp-sig",
    issuedAt: TRANSPARENCY_TEST_ISSUED_AT,
    logId,
    logKeyFingerprint: TRANSPARENCY_TEST_LOG_KEY_FP,
    logRoot,
    mapRoot: null,
    signature: "ml-dsa-sig",
    treeSize,
    version: 1 as const,
    witnessCosignatures: [
      {
        algorithm: "ed25519-cosignature-v1" as const,
        signature: "witness-sig",
        timestampUnixSeconds: 1_798_502_400,
        witnessId: "witness.example/prod",
      },
    ],
  };
}

export function encodedTransparencyLogPath(
  logId: string,
  suffix: string,
): string {
  return `/transparency/logs/${encodeURIComponent(logId)}${suffix}`;
}

export function createTransparencyEventRecorder() {
  const published: PublishedRealtimeEvent[] = [];
  const publish = async (event: PublishedRealtimeEvent) => {
    published.push(event);
  };
  return { eventPublisher: { publish }, publish, published };
}

export function createTransparencyLogRuntime(
  provisioned: ProvisionedTestTransparencyLog,
  options?: {
    readonly baseRuntime?: ApiServiceRuntime;
    readonly overrides?: Partial<ApiServiceRuntime>;
    readonly signingKeys?: ApiServiceRuntime["transparencySigningKeys"];
  },
): ApiServiceRuntime {
  return {
    ...(options?.baseRuntime ?? getDefaultApiServiceRuntime()),
    transparencyLogId: provisioned.logId,
    transparencySigningKeys:
      options?.signingKeys ??
      new Map([[provisioned.logId, provisioned.signingKey]]),
    ...options?.overrides,
  };
}

export async function loadContainerDeleteEventHash(
  containerId: string,
): Promise<string | undefined> {
  const [row] = await db
    .select({ eventHash: accessEvents.eventHash })
    .from(accessEvents)
    .where(
      and(
        eq(accessEvents.objectKind, "container"),
        eq(accessEvents.objectId, containerId),
        eq(accessEvents.eventType, "container.delete"),
      ),
    );
  return row?.eventHash;
}

export async function preparePurgeProofLeafHash(input: {
  readonly eventHash: string;
  readonly objectId: string;
  readonly objectKind: "container" | "document";
  readonly organizationId: string;
  readonly prevHash: string;
  readonly sourceContainerId?: string | null;
}): Promise<string> {
  return (
    await prepareCanonicalTransparencyLeaf({
      eventHash: input.eventHash,
      leafKind: "purge_proof",
      objectId: input.objectId,
      objectKind: input.objectKind,
      organizationId: input.organizationId,
      prevHash: input.prevHash,
      sourceContainerId: input.sourceContainerId ?? null,
    })
  ).leafHash;
}
