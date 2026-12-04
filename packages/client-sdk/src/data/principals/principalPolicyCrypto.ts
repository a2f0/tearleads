import { type RecipientEntry, unwrapDek } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type { PrincipalMemberEnvelopeResponse } from "@tearleads/validators/response";
import type { SerializedKeyEnvelope } from "@tearleads/validators/util";
import type { PrincipalKeyEnvelopeCandidate } from "../persistence/principalKeys/principalKeyEnvelopeCandidates";
import { PrincipalPolicyBundleRepository } from "../persistence/principalPolicy/principalPolicyBundleRepository";
import {
  refreshUnwrapSecretKeys,
  type UnwrapSecretKey,
  unwrapDekWithSecretKeys,
} from "../shared/unwrapSecretKeys";
import type { ExecSql } from "../sqlite/sqlSchema";

interface PrincipalPolicyResolutionContext {
  bundlesByKeyFingerprint: ReadonlyMap<
    string,
    ReadonlyArray<PrincipalKeyEnvelopeCandidate>
  >;
}

function toKeyEnvelopeEntries(
  envelopes: ReadonlyArray<SerializedKeyEnvelope>,
): RecipientEntry[] {
  return envelopes.map((envelope) => ({
    keyFingerprint: envelope.keyFingerprint,
    kemCipherText: base64ToBytes(envelope.kemCipherText),
    wrappedKey: base64ToBytes(envelope.wrappedKey),
  }));
}

function toMemberEnvelopeEntries(
  envelopes: ReadonlyArray<PrincipalMemberEnvelopeResponse>,
): RecipientEntry[] {
  return envelopes.map((envelope) => ({
    keyFingerprint: envelope.memberKeyFingerprint,
    kemCipherText: base64ToBytes(envelope.kemCipherText),
    wrappedKey: base64ToBytes(envelope.wrappedKey),
  }));
}

function principalBundleKey(
  bundle: Pick<
    PrincipalKeyEnvelopeCandidate["currentState"],
    "principalType" | "principalId"
  >,
): string {
  return `${bundle.principalType}:${bundle.principalId}`;
}

async function createPrincipalPolicyResolutionContext(
  execSql: ExecSql,
  fingerprints: readonly string[],
): Promise<PrincipalPolicyResolutionContext> {
  const bundles = await new PrincipalPolicyBundleRepository(
    execSql,
  ).loadPrincipalKeyEnvelopeCandidates(fingerprints);
  const bundlesByKeyFingerprint = new Map<
    string,
    PrincipalKeyEnvelopeCandidate[]
  >();

  for (const bundle of bundles) {
    const matchingBundles =
      bundlesByKeyFingerprint.get(bundle.currentState.keyFingerprint) ?? [];
    matchingBundles.push(bundle);
    bundlesByKeyFingerprint.set(
      bundle.currentState.keyFingerprint,
      matchingBundles,
    );
  }

  return {
    bundlesByKeyFingerprint,
  };
}

async function unwrapPrincipalSecretKey(
  bundle: PrincipalKeyEnvelopeCandidate,
  secretKey: UnwrapSecretKey,
  allowRefresh = true,
): Promise<Uint8Array> {
  const principalKey = principalBundleKey(bundle.currentState);
  const memberEnvelopeEntries = toMemberEnvelopeEntries(
    bundle.currentMemberEnvelopes.envelopes,
  );

  try {
    return await unwrapDekWithSecretKeys(memberEnvelopeEntries, secretKey, {
      allowRefresh,
    });
  } catch {
    // No transitive fallback: a principal's envelopes are all addressed to
    // users directly, so if this identity key opens none of them the requester
    // is not a member.
  }

  throw new Error(`No matching principal member envelope for ${principalKey}`);
}

async function tryUnwrapWithCandidatePolicies(
  envelopes: ReadonlyArray<SerializedKeyEnvelope>,
  keyEntries: ReturnType<typeof toKeyEnvelopeEntries>,
  bundlesByKeyFingerprint: ReadonlyMap<
    string,
    ReadonlyArray<PrincipalKeyEnvelopeCandidate>
  >,
  secretKey: UnwrapSecretKey,
): Promise<Uint8Array | null> {
  const attemptedFingerprints = new Set<string>();
  for (const envelope of envelopes) {
    if (attemptedFingerprints.has(envelope.keyFingerprint)) continue;
    attemptedFingerprints.add(envelope.keyFingerprint);
    const candidateBundles =
      bundlesByKeyFingerprint.get(envelope.keyFingerprint) ?? [];
    for (const bundle of candidateBundles) {
      try {
        const principalSecretKey = await unwrapPrincipalSecretKey(
          bundle,
          secretKey,
          false,
        );
        return await unwrapDek(keyEntries, principalSecretKey);
      } catch {}
    }
  }
  return null;
}

export async function unwrapKeyEnvelopesWithPrincipalPolicies(input: {
  allowRefresh?: boolean | undefined;
  envelopes: ReadonlyArray<SerializedKeyEnvelope>;
  execSql?: ExecSql | undefined;
  secretKey: UnwrapSecretKey;
}): Promise<Uint8Array> {
  const allowRefresh = input.allowRefresh !== false;
  const keyEntries = toKeyEnvelopeEntries(input.envelopes);

  try {
    return await unwrapDekWithSecretKeys(keyEntries, input.secretKey, {
      allowRefresh: allowRefresh && !input.execSql,
    });
  } catch {
    if (!input.execSql) {
      throw new Error(
        "No matching key envelope entry found for this secret key and no principal policy cache is available",
      );
    }
  }

  const context = await createPrincipalPolicyResolutionContext(
    input.execSql,
    input.envelopes.map((envelope) => envelope.keyFingerprint),
  );
  const directCandidate = await tryUnwrapWithCandidatePolicies(
    input.envelopes,
    keyEntries,
    context.bundlesByKeyFingerprint,
    input.secretKey,
  );
  if (directCandidate) return directCandidate;

  // Refresh the install's own device chain at most once after every held-key
  // and cached-policy attempt has missed, so non-member candidate groups never
  // trigger self-chain fetches.
  const refreshedKeys = allowRefresh
    ? await refreshUnwrapSecretKeys(input.secretKey)
    : null;
  if (refreshedKeys && refreshedKeys.length > 0) {
    try {
      return await unwrapDekWithSecretKeys(keyEntries, refreshedKeys, {
        allowRefresh: false,
      });
    } catch {}
    const refreshedCandidate = await tryUnwrapWithCandidatePolicies(
      input.envelopes,
      keyEntries,
      context.bundlesByKeyFingerprint,
      refreshedKeys,
    );
    if (refreshedCandidate) return refreshedCandidate;
  }

  throw new Error(
    "No matching key envelope entry found for this secret key or cached principal policies",
  );
}
