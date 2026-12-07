import { computeAccessManifestHash } from "../access/accessEvent";
import {
  grant,
  groupHead,
  hash,
  ORGANIZATION,
  policyOf,
  rootState,
  verified,
} from "../containerAccess/containerAccessVectors.testFixtures";
import type { DocumentLinkSetManifestState } from "./documentAccessTypes";
import { deriveDocumentLinkSetManifest } from "./documentLinkSetManifest";

/*
 * The scenes the document access vectors are set in: a document that
 * `alice` links into containers she can write to. Nothing here is signed: a
 * vector holds what a verifier is handed, and a verified value is handed to
 * it as a plain object.
 */

export type Scene = Record<string, unknown>;
export type NamedScene = readonly [string, Scene];

export const DOCUMENT = "document-1";
export const EVENT_HASH = hash("e9");

const container = (containerId: string, byte: string, fields: Scene = {}) =>
  verified(
    {
      ...rootState,
      containerId,
      metadataDocumentId: `metadata-${containerId}`,
      // No verifier of a document reads a container's key.
      containerKeyEpochId: null,
      containerKeyPublicKey: null,
      ...fields,
    },
    byte,
  );

/** Three roots `alice` administers. */
export const FIRST = container("container-first", "a1");
export const SECOND = container("container-second", "a2");
export const THIRD = container("container-third", "a3");
/** A root `alice` may only read. */
export const READER = container("container-reader", "a4", {
  directGrants: [grant("user", "alice", "read")],
});
/** A root of another organization. */
export const FOREIGN = container("container-foreign", "a5", {
  organizationId: "organization-2",
});
/** A child of the first root, which grants `alice` nothing itself. */
export const CHILD = container("container-child", "a6", {
  parentContainerId: FIRST.state.containerId,
  parentManifestHash: FIRST.manifestHash,
  directGrants: [grant("user", "bob", "write")],
});
const GROUP = groupHead("group-1");
/** A root that grants a group write access. */
export const GROUPED = container("container-grouped", "a7", {
  directGrants: [grant("group", "group-1", "write")],
  referencedPrincipalHeads: [GROUP],
});
/** The group's policy now: `alice` is a member. */
export const MEMBER_POLICY = policyOf(GROUP, ["alice"]);
/** The group's policy after `alice` left: she was a member at the cited state. */
export const FORMER_MEMBER_POLICY = policyOf(
  groupHead("group-1", { version: 4, stateHash: hash("ac") }),
  [],
  [{ state: { ...GROUP }, projection: [{ userId: "alice" }], grants: [] }],
);

/** A verified container manifest, as far as a body names one. */
interface Container {
  readonly state: { readonly containerId: string };
  readonly manifestHash: string;
}

export const linkBody = (target: Container) => ({
  eventType: "document.link",
  blobRewraps: [],
  containerId: target.state.containerId,
  containerManifestHash: target.manifestHash,
});

export const unlinkBody = (target: Container) => ({
  ...linkBody(target),
  eventType: "document.unlink",
});

/** A verified event of `body` on the document, signed by `alice`. */
export const eventOf = (body: Scene | null, fields: Scene = {}) => {
  const { eventType = "document.link" } = body ?? {};
  return eventWith(body, { eventType, ...fields });
};

const eventWith = (body: Scene | null, fields: Scene) => ({
  eventHash: EVENT_HASH,
  body,
  event: {
    version: 1,
    eventId: "event-1",
    objectKind: "document",
    objectId: DOCUMENT,
    organizationId: ORGANIZATION,
    previousManifestHash: null,
    dependencyManifestHashes: [],
    bodyHash: hash("b0"),
    signerUserId: "alice",
    signerDeviceId: "device-1",
    signerKeyFingerprint: hash("f0"),
    signedAt: "2026-04-07T12:00:00.000Z",
    ...fields,
  },
});

export const linkSetState = (
  linkedContainerIds: readonly unknown[],
  fields: Scene = {},
): Scene => ({
  version: 1,
  documentId: DOCUMENT,
  organizationId: ORGANIZATION,
  epoch: 1,
  previousManifestHash: null,
  eventHash: hash("e1"),
  linkedContainerIds,
  ...fields,
});

/** A verified link set of the document over `containers`. */
export const linkSet = (
  containers: readonly Container[],
  byte = "d1",
  fields: Scene = {},
) =>
  verified(
    linkSetState(
      containers.map(({ state }) => state.containerId).sort(),
      fields,
    ),
    byte,
  );

export async function manifestOf(state: Scene) {
  return deriveDocumentLinkSetManifest(
    state as unknown as DocumentLinkSetManifestState,
  );
}

export async function manifestHashOf(state: Scene): Promise<string> {
  return computeAccessManifestHash(await manifestOf(state));
}

/** The state an event leaves the document in after `previous`. */
export const stateAfter = (
  previous: { state: { epoch?: unknown }; manifestHash: string } | null,
  linkedContainerIds: readonly unknown[],
): Scene =>
  linkSetState(linkedContainerIds, {
    epoch: previous ? Number(previous.state.epoch) + 1 : 1,
    previousManifestHash: previous ? previous.manifestHash : null,
    eventHash: EVENT_HASH,
  });

/** `scene` with the hash of the manifest `state` derives. */
export async function expecting(scene: Scene, state: Scene): Promise<Scene> {
  return { ...scene, expectedManifestHash: await manifestHashOf(state) };
}

export const hashesOf = (
  ...manifests: readonly { manifestHash: string }[]
): string[] => manifests.map(({ manifestHash }) => manifestHash).sort();
