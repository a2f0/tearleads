import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { principalPolicyMatchesReference } from "../containerAccess/containerAccess";
import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import type { PrincipalPolicyAuthorization } from "../principalPolicy/principalPolicyTypes";
import {
  creationEvidence,
  indexer,
  type ManifestsByHash,
  parentLineageEvidence,
} from "./containerKekLineageEvidence";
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
 * A container's history has no limit a request could carry whole, so of
 * each manifest only what the core reads of that manifest crosses: the
 * container of every one, the hash and epoch of those at the served key
 * epoch, and more of the few the core reads more of. Which key epoch a
 * manifest is at, and which manifests the served key epoch and wraps name,
 * is read here; evidence that lacks what the core needs is a fault there,
 * never an acceptance.
 *
 * A value is read with `?.` so that one a caller did not fill in crosses as
 * `undefined`, where the core refuses it if it needs it, and is not a fault
 * here where the TypeScript never read it.
 */

type Policies = readonly PrincipalPolicyAuthorization[];
type Manifest = VerifiedContainerAccessManifest;
type Evidence = Record<string, unknown>;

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
  return {
    containerId: parent.containerId,
    containerKeyEpochId: parent.containerKeyEpochId,
    keyEpochHash: parent.keyEpochHash,
    anchored: "accessManifestHash" in parent,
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

/** What the served key epoch and wraps name of the container's manifests. */
interface Named {
  /** The key epoch's id: the manifests at it cross with their hash. */
  readonly keyEpochId: unknown;
  /** The manifest the key epoch says it began at. */
  readonly createdByManifestHash: unknown;
  /** The parent epoch the key epoch is pinned to. */
  readonly parentContainerKeyEpochId: unknown;
  /** The manifests the wraps say they were made at. */
  readonly wrapManifestHashes: ReadonlySet<unknown>;
}

function namedBy(keyEpoch: unknown, wraps: unknown): Named {
  const epoch = isPlainObject(keyEpoch) ? keyEpoch : {};
  const wrapManifestHashes = new Set<unknown>();
  if (Array.isArray(wraps)) {
    for (const wrap of wraps) {
      if (isPlainObject(wrap)) {
        const { wrapManifestHash } = wrap;
        wrapManifestHashes.add(wrapManifestHash);
      }
    }
  }
  const { createdByManifestHash, id, parentContainerKeyEpochId } = epoch;
  return {
    keyEpochId: id,
    createdByManifestHash,
    parentContainerKeyEpochId,
    wrapManifestHashes,
  };
}

/**
 * What the core reads of a manifest of the container beyond its container
 * and key epoch, where the key epoch or a wrap names it: what its event
 * signed, if the key epoch began at it, and its recipients, if a wrap was
 * made at it.
 */
function namedManifestEvidence(
  manifest: Manifest,
  named: Named,
  policies: Policies,
  parents: ManifestsByHash,
): Evidence | undefined {
  const hash = manifest?.manifestHash;
  const began = hash === named.createdByManifestHash;
  const wrappedAt = named.wrapManifestHashes.has(hash);
  if (!began && !wrappedAt) return undefined;
  return {
    ...(began ? { creation: creationEvidence(manifest, parents) } : {}),
    ...(wrappedAt
      ? {
          parentContainerId: manifest?.state?.parentContainerId,
          recipients: recipientEvidence(manifest, policies),
        }
      : {}),
  };
}

/**
 * The container's verified history, in order, as the core reads it: the
 * distinct container ids its manifests hold, and each manifest as where its
 * container id is among them. A manifest at the served key epoch crosses as
 * a list of that, its hash, its epoch, and what the core reads of it by
 * name. One at another key epoch is read only for its container, so it
 * crosses as that number alone, and consecutive ones of one container as
 * one: a history of any length is as long, here, as its manifests at the
 * served key epoch.
 */
function historyEvidence(
  history: readonly Manifest[] | undefined,
  named: Named,
  policies: Policies,
  parents: ManifestsByHash,
): unknown {
  if (history === undefined || history === null) return undefined;
  const containerIds = indexer();
  const manifests: unknown[] = [];
  for (const manifest of Array.from(history)) {
    const state = manifest?.state;
    const container = containerIds.of(state?.containerId);
    if (state?.containerKeyEpochId !== named.keyEpochId) {
      if (manifests.at(-1) !== container) manifests.push(container);
      continue;
    }
    const more = namedManifestEvidence(manifest, named, policies, parents);
    manifests.push([
      container,
      manifest?.manifestHash,
      state?.epoch,
      ...(more === undefined ? [] : [more]),
    ]);
  }
  return { containerIds: containerIds.values, manifests };
}

/**
 * The verified values `verifyContainerKekState` is handed, as the core reads
 * them. `keyEpoch` and `wraps` are the artifacts the core reads beside this
 * evidence, as they cross. The current manifest's public key is 2 KiB of
 * text: where the caller sends it beside the evidence, the evidence holds
 * none.
 */
export function containerKekStateEvidence(
  {
    allowHistoricalParentEpoch = false,
    containerManifest,
    containerManifestHistory,
    parentKekState,
    parentManifestHistory,
    principalPolicies = [],
  }: Omit<
    VerifyContainerKekStateInput,
    "keyEpoch" | "userRecipientKeys" | "wraps"
  >,
  keyEpoch: unknown,
  wraps: unknown,
  { publicKeyCrossesApart = false } = {},
): unknown {
  const named = namedBy(keyEpoch, wraps);
  let byHash: ReadonlyMap<unknown, Manifest> | undefined;
  const parents: ManifestsByHash = () => {
    byHash ??= new Map(
      Array.from(parentManifestHistory ?? [], (manifest) => [
        manifest?.manifestHash,
        manifest,
      ]),
    );
    return byHash;
  };
  const state = containerManifest?.state;
  const allowed = Boolean(allowHistoricalParentEpoch);
  return {
    containerManifest: {
      manifestHash: containerManifest?.manifestHash,
      containerId: state?.containerId,
      containerKeyEpochId: state?.containerKeyEpochId,
      epoch: state?.epoch,
      parentContainerId: state?.parentContainerId,
      creation: creationEvidence(containerManifest, parents),
      recipients: recipientEvidence(containerManifest, principalPolicies),
      ...(publicKeyCrossesApart
        ? {}
        : { containerKeyPublicKey: state?.containerKeyPublicKey }),
    },
    containerManifestHistory: historyEvidence(
      containerManifestHistory,
      named,
      principalPolicies,
      parents,
    ),
    parentKekState: parentEvidence(parentKekState),
    hasParentHistory:
      parentManifestHistory !== undefined && parentManifestHistory !== null,
    allowHistoricalParentEpoch: allowed,
    parentLineage: allowed
      ? parentLineageEvidence({
          parent: parentKekState,
          parentManifestHistory,
          pinnedEpochId: named.parentContainerKeyEpochId,
          parents,
        })
      : undefined,
  };
}
