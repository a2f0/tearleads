import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type { PrincipalHistoryVerificationKind } from "@tearleads/api-shared/schema";
import {
  computePrincipalContainerGrantRoot,
  computePrincipalProjectionRoot,
  normalizePrincipalContainerGrants,
  normalizePrincipalProjectionMembers,
  type PrincipalPolicyStateChainEntry,
  type ReferencedPrincipalHead,
  serializeUnsignedPrincipalState,
  toFingerprint,
} from "@tearleads/crypto";
import {
  readPrincipalHistoryEntriesAtVersions,
  readPrincipalHistoryPage,
} from "../../access/read/principalHistoryProgress";
import type { PrincipalPolicyArtifactRead } from "../../access/read/principalPolicyArtifacts";
import { canonicalJsonEquals } from "../../utils/canonicalJson";
import {
  loadArtifactSignerPublicKey,
  type SignerCache,
} from "../signerPublicKey";
import { PrincipalPolicyError, toPrincipalStateResponse } from "./shared";

export function principalHistoryHead(
  head: ReferencedPrincipalHead,
): ReferencedPrincipalHead {
  return {
    principalType: head.principalType,
    principalId: head.principalId,
    version: head.version,
    keyEpoch: head.keyEpoch,
    stateHash: head.stateHash,
    keyFingerprint: head.keyFingerprint,
  };
}

export function principalHistoryError(
  kind: PrincipalHistoryVerificationKind,
  message: string,
): PrincipalPolicyError {
  const label = kind === "authority" ? "external admin" : "principal";
  return new PrincipalPolicyError(
    `Stored ${label} policy failed integrity verification: ${message}`,
    409,
  );
}

type StoredHistoryEntry = Awaited<
  ReturnType<typeof readPrincipalHistoryPage>
>[number];

function toPrincipalHistoryEntry(
  entry: StoredHistoryEntry,
): PrincipalPolicyStateChainEntry {
  return {
    state: toPrincipalStateResponse(entry.state),
    projection: entry.projection.map(
      ({ userId, role, identityBundleFingerprint }) => ({
        userId,
        role,
        identityBundleFingerprint,
      }),
    ),
    grants: entry.grants.map(({ containerId, accessLevel }) => ({
      containerId,
      accessLevel,
    })),
  };
}

export async function readPrincipalHistoryEntry(
  executor: DatabaseSession,
  scope: Pick<ReferencedPrincipalHead, "principalType" | "principalId">,
  version: number,
  kind: PrincipalHistoryVerificationKind,
  artifactRead?: PrincipalPolicyArtifactRead,
): Promise<PrincipalPolicyStateChainEntry> {
  const [entry] = await readPrincipalHistoryPage(
    executor,
    {
      ...scope,
      afterVersion: version - 1,
      throughVersion: version,
    },
    artifactRead,
  );
  if (!entry)
    throw principalHistoryError(kind, "principal history entry is missing");
  return toPrincipalHistoryEntry(entry);
}

/**
 * Read several entries of one principal by version in one set read. A missing
 * version is absent from the map, so the caller raises it at its citation.
 */
export async function readPrincipalHistoryEntries(
  executor: DatabaseSession,
  scope: Pick<ReferencedPrincipalHead, "principalType" | "principalId">,
  versions: readonly number[],
): Promise<Map<number, PrincipalPolicyStateChainEntry>> {
  const entries = await readPrincipalHistoryEntriesAtVersions(executor, {
    principalType: scope.principalType,
    principalId: scope.principalId,
    versions,
  });
  return new Map(
    entries.map((entry) => [
      entry.state.version,
      toPrincipalHistoryEntry(entry),
    ]),
  );
}

export async function principalHistorySigner(
  executor: DatabaseSession,
  entry: PrincipalPolicyStateChainEntry,
  kind: PrincipalHistoryVerificationKind,
  signers: SignerCache,
) {
  const { signerDeviceId, signerUserId, signerUserKeyFingerprint } =
    entry.state;
  const signingPublicKey = await loadArtifactSignerPublicKey(
    executor,
    {
      artifact: { deviceName: signerDeviceId, stored: true },
      userId: signerUserId,
      fingerprint: signerUserKeyFingerprint,
      error: () =>
        principalHistoryError(
          kind,
          "principal policy signer is missing or inconsistent",
        ),
    },
    signers,
  );
  if ((await toFingerprint(signingPublicKey)) !== signerUserKeyFingerprint)
    throw principalHistoryError(
      kind,
      "principal policy signer key fingerprint does not match public key",
    );
  return {
    userId: signerUserId,
    signerDeviceId,
    signingKeyFingerprint: signerUserKeyFingerprint,
    signingPublicKey,
  };
}

/** A persisted prefix never licenses substituting its stored final entry. */
export async function assertPrincipalHistoryEntryUnchanged(
  executor: DatabaseSession,
  expected: PrincipalPolicyStateChainEntry,
  kind: PrincipalHistoryVerificationKind,
  signers: SignerCache,
  artifactRead?: PrincipalPolicyArtifactRead,
): Promise<void> {
  const stored = await readPrincipalHistoryEntry(
    executor,
    expected.state,
    expected.state.version,
    kind,
    artifactRead,
  );
  if (
    (await computePrincipalProjectionRoot(stored.projection)) !==
    expected.state.projectionRoot
  )
    throw principalHistoryError(
      kind,
      "principal policy projection root does not match projection",
    );
  if (
    (await computePrincipalContainerGrantRoot(stored.grants)) !==
    expected.state.grantRoot
  )
    throw principalHistoryError(
      kind,
      "principal policy grant root does not match grants",
    );
  if (
    stored.state.stateHash !== expected.state.stateHash ||
    stored.state.signature !== expected.state.signature ||
    (await serializeUnsignedPrincipalState(stored.state)) !==
      (await serializeUnsignedPrincipalState(expected.state)) ||
    !canonicalJsonEquals(
      normalizePrincipalProjectionMembers(stored.projection),
      normalizePrincipalProjectionMembers(expected.projection),
    ) ||
    !canonicalJsonEquals(
      normalizePrincipalContainerGrants(stored.grants),
      normalizePrincipalContainerGrants(expected.grants),
    )
  )
    throw principalHistoryError(
      kind,
      "saved principal history differs from stored artifacts",
    );
  await principalHistorySigner(executor, stored, kind, signers);
}
