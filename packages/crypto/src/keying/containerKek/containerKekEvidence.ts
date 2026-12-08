import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import {
  principalPolicyHeadsEvidence,
  resolveReferencedPrincipalMatchesInCore,
} from "../principalPolicy/principalPolicyCrossingLookup";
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
 * verifier is handed. Nothing here judges an artifact. Verified principal
 * policies cross as stripped heads (`principalPolicies`) for the core to match
 * directly; when a policy collection exceeds one request's budget, cited heads
 * are matched through streamed `ResolvePrincipalPolicyReferences` calls first.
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
type ResolvedMatches = ReadonlyMap<unknown, boolean>;

/**
 * Matches all principal heads cited by `manifests` against `policies` via
 * streamed Rust `ResolvePrincipalPolicyReferences` RPCs.
 */
export function resolveContainerKekPolicyMatches(
  manifests: readonly (Manifest | undefined)[],
  policies: Policies,
): ResolvedMatches {
  const heads: unknown[] = [];
  const seen = new Set<unknown>();
  for (const manifest of manifests) {
    const referenced = manifest?.state?.referencedPrincipalHeads;
    if (!Array.isArray(referenced)) continue;
    for (const head of referenced) {
      if (seen.has(head)) continue;
      seen.add(head);
      heads.push(head);
    }
  }
  const matches = resolveReferencedPrincipalMatchesInCore(heads, policies);
  const map = new Map<unknown, boolean>();
  for (let index = 0; index < heads.length; index += 1) {
    map.set(heads[index], matches[index] ?? false);
  }
  return map;
}

/**
 * What decides who a container's key is wrapped to: its direct grants, each
 * as its subject's type and id; each principal head it cites (raw when
 * `principalPolicies` crosses inline, or paired with its Rust-resolved match
 * boolean on the streamed fallback); and the user device heads it cites.
 */
function recipientEvidence(
  manifest: Manifest,
  resolvedMatches?: ResolvedMatches,
): unknown {
  const state = manifest?.state;
  const heads = state?.referencedPrincipalHeads;
  return {
    directGrants: state?.directGrants?.map((grant) => [
      grant?.subjectType,
      grant?.subjectId,
    ]),
    principals:
      resolvedMatches === undefined
        ? heads
        : heads?.map((head) => [head, resolvedMatches.get(head) ?? false]),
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
export function containerKekRecipientEvidence(
  {
    containerManifest,
    parentKekState,
    principalPolicies = [],
  }: DeriveContainerKekRecipientTargetsInput,
  { resolvedMatches }: { readonly resolvedMatches?: ResolvedMatches } = {},
): unknown {
  const policies =
    resolvedMatches === undefined
      ? principalPolicyHeadsEvidence(principalPolicies)
      : undefined;
  return {
    containerManifest: {
      parentContainerId: containerManifest?.state?.parentContainerId,
      recipients: recipientEvidence(containerManifest, resolvedMatches),
    },
    parentKekState: parentEvidence(parentKekState),
    ...(policies === undefined ? {} : { principalPolicies: policies }),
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
  resolvedMatches: ResolvedMatches | undefined,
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
          recipients: recipientEvidence(manifest, resolvedMatches),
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
  resolvedMatches: ResolvedMatches | undefined,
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
    const more = namedManifestEvidence(
      manifest,
      named,
      resolvedMatches,
      parents,
    );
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
  {
    publicKeyCrossesApart = false,
    resolvedMatches,
  }: {
    readonly publicKeyCrossesApart?: boolean;
    readonly resolvedMatches?: ResolvedMatches;
  } = {},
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
  const policies =
    resolvedMatches === undefined
      ? principalPolicyHeadsEvidence(principalPolicies)
      : undefined;
  return {
    containerManifest: {
      manifestHash: containerManifest?.manifestHash,
      containerId: state?.containerId,
      containerKeyEpochId: state?.containerKeyEpochId,
      epoch: state?.epoch,
      parentContainerId: state?.parentContainerId,
      creation: creationEvidence(containerManifest, parents),
      recipients: recipientEvidence(containerManifest, resolvedMatches),
      ...(publicKeyCrossesApart
        ? {}
        : { containerKeyPublicKey: state?.containerKeyPublicKey }),
    },
    containerManifestHistory: historyEvidence(
      containerManifestHistory,
      named,
      resolvedMatches,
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
    ...(policies === undefined ? {} : { principalPolicies: policies }),
  };
}
