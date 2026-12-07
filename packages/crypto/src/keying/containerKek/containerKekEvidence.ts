import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { principalPolicyMatchesReference } from "../containerAccess/containerAccess";
import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import type { PrincipalPolicyAuthorization } from "../principalPolicy/principalPolicyTypes";
import type {
  ContainerKekParentBinding,
  DeriveContainerKekRecipientTargetsInput,
  VerifiedContainerKekState,
  VerifyContainerKekStateInput,
} from "./containerKekTypes";

/*
 * What `@tearleads/core` reads of the verified values a container KEK
 * verifier is handed. Nothing here judges an artifact. A value another
 * verifier accepted crosses as the fields the TypeScript read of it, and one
 * answer that is not the core's yet crosses beside them: whether a verified
 * principal policy holds the state a container cites, which
 * `principalPolicyMatchesReference` of `keying/containerAccess` decides.
 *
 * A value is read with `?.` so that one a caller did not fill in crosses as
 * `undefined`, where the core refuses it if it needs it, and is not a fault
 * here where the TypeScript never read it.
 */

type Policies = readonly PrincipalPolicyAuthorization[];
type Manifest = VerifiedContainerAccessManifest;

/**
 * What decides who a container's key is wrapped to: its direct grants, each
 * as its subject's type and id; each principal head it cites and whether a
 * verified policy holds that state; and the user device heads it cites.
 */
function recipientEvidence(manifest: Manifest, policies: Policies): unknown {
  const state = manifest?.state;
  return {
    directGrants: state?.directGrants?.map((grant) => [
      grant?.subjectType,
      grant?.subjectId,
    ]),
    principals: state?.referencedPrincipalHeads?.map((head) => [
      head,
      policies.some((policy) =>
        principalPolicyMatchesReference({ policy, reference: head }),
      ),
    ]),
    userDeviceHeads: state?.referencedUserDeviceHeads,
  };
}

/** Where a manifest sits and which key epoch it is at. */
function placeEvidence(manifest: Manifest): Record<string, unknown> {
  const state = manifest?.state;
  return {
    manifestHash: manifest?.manifestHash,
    containerId: state?.containerId,
    containerKeyEpochId: state?.containerKeyEpochId,
    organizationId: state?.organizationId,
    parentContainerId: state?.parentContainerId,
    parentManifestHash: state?.parentManifestHash,
    eventHash: manifest?.event?.eventHash,
    dependencyManifestHashes: manifest?.event?.event?.dependencyManifestHashes,
  };
}

/**
 * One manifest of the container whose key state is verified. `recipients`
 * says whether the core derives who the key is wrapped to at this manifest:
 * it does for the current one and for each a wrap cites.
 */
function keyedManifestEvidence(
  manifest: Manifest,
  policies: Policies,
  recipients: boolean,
): Record<string, unknown> {
  return {
    ...placeEvidence(manifest),
    epoch: manifest?.state?.epoch,
    eventType: manifest?.event?.event?.eventType,
    ...(recipients
      ? { recipients: recipientEvidence(manifest, policies) }
      : {}),
  };
}

/** One verified manifest of the parent's signed lineage. */
function lineageManifestEvidence(manifest: Manifest): Record<string, unknown> {
  return {
    ...placeEvidence(manifest),
    previousManifestHash: manifest?.manifest?.previousManifestHash,
  };
}

/**
 * The parent's key state as a child binds it. `anchored` says the caller
 * handed a verified state, which names the manifest a historical epoch is
 * resolved from, and not only a cited binding.
 */
function parentEvidence(
  parent:
    | ContainerKekParentBinding
    | VerifiedContainerKekState
    | null
    | undefined,
): unknown {
  if (!parent) return null;
  const anchored = "accessManifestHash" in parent;
  return {
    containerId: parent.containerId,
    containerKeyEpochId: parent.containerKeyEpochId,
    keyEpochHash: parent.keyEpochHash,
    anchored,
    accessManifestHash: anchored ? parent.accessManifestHash : undefined,
  };
}

/**
 * The verified values `deriveContainerKekRecipientTargets` is handed, as the
 * core reads them.
 */
export function containerKekRecipientEvidence({
  containerManifest,
  parentKekState,
  principalPolicies = [],
}: DeriveContainerKekRecipientTargetsInput): unknown {
  return {
    containerManifest: {
      parentContainerId: containerManifest?.state?.parentContainerId,
      recipients: recipientEvidence(containerManifest, principalPolicies),
    },
    parentKekState: parentEvidence(parentKekState),
  };
}

/** The manifests `wraps` cite, as far as `wraps` is a list of objects. */
function citedManifestHashes(wraps: unknown): Set<unknown> {
  const cited = new Set<unknown>();
  if (!Array.isArray(wraps)) return cited;
  for (const wrap of wraps) {
    if (isPlainObject(wrap)) {
      const { wrapManifestHash } = wrap;
      cited.add(wrapManifestHash);
    }
  }
  return cited;
}

/**
 * The verified values `verifyContainerKekState` is handed, as the core reads
 * them. `wraps` is the list the core reads beside this evidence: a manifest
 * of the container's history carries its recipients only if a wrap of that
 * list cites it, which is the only case the core derives them for. The
 * current manifest's public key is 2 KiB of text: where the caller sends it
 * beside the evidence, the evidence holds none.
 */
export function containerKekStateEvidence(
  {
    allowHistoricalParentEpoch = false,
    containerManifest,
    containerManifestHistory,
    parentKekState,
    parentManifestHistory,
    principalPolicies = [],
  }: Omit<VerifyContainerKekStateInput, "keyEpoch" | "userRecipientKeys">,
  wraps: unknown,
  { publicKeyCrossesApart = false } = {},
): unknown {
  const cited = citedManifestHashes(wraps);
  const current = keyedManifestEvidence(
    containerManifest,
    principalPolicies,
    true,
  );
  return {
    containerManifest: publicKeyCrossesApart
      ? current
      : {
          ...current,
          containerKeyPublicKey:
            containerManifest?.state?.containerKeyPublicKey,
        },
    containerManifestHistory: containerManifestHistory?.map((manifest) =>
      keyedManifestEvidence(
        manifest,
        principalPolicies,
        cited.has(manifest?.manifestHash),
      ),
    ),
    parentKekState: parentEvidence(parentKekState),
    parentManifestHistory: parentManifestHistory?.map(lineageManifestEvidence),
    allowHistoricalParentEpoch: Boolean(allowHistoricalParentEpoch),
  };
}
