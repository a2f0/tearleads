import { test } from "bun:test";
import {
  grant,
  hash,
  ORGANIZATION,
  verified,
} from "../containerAccess/containerAccessVectors.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { documentPurgeEvidence } from "./documentAccessEvidence";
import {
  CHILD,
  DOCUMENT,
  EVENT_HASH,
  FIRST,
  FORMER_MEMBER_POLICY,
  GROUPED,
  linkSet,
  MEMBER_POLICY,
  READER,
  type Scene,
  SECOND,
  THIRD,
} from "./documentAccessVectors.testFixtures";
import {
  type VerifyDocumentPurgeEventInput,
  verifyDocumentPurgeEvent,
} from "./documentPurge";

const OP = "verifyDocumentPurgeEvent";

interface Manifest {
  readonly state: { readonly containerId: string };
  readonly manifestHash: string;
}

const LINKED = linkSet([CHILD]);

const purgeBody = (path: readonly Manifest[], fields: Scene = {}): Scene => ({
  eventType: "document.purge",
  authorizingContainerManifestHashes: path.map(
    ({ manifestHash }) => manifestHash,
  ),
  containerId: path.at(-1)?.state.containerId,
  containerManifestHash: path.at(-1)?.manifestHash,
  documentManifestHash: LINKED.manifestHash,
  ...fields,
});

/** A purge of the document, authorized through `path`. */
const purge = (
  rest: Scene = {},
  eventFields: Scene = {},
  bodyFields: Scene = {},
  path: readonly Manifest[] = [FIRST, CHILD],
): Scene => {
  const body = purgeBody(path, bodyFields);
  const { authorizingContainerManifestHashes: hashes } = body;
  return {
    event: {
      eventHash: EVENT_HASH,
      body,
      event: {
        version: 1,
        eventId: "event-1",
        eventType: "document.purge",
        objectKind: "document",
        objectId: DOCUMENT,
        organizationId: ORGANIZATION,
        previousManifestHash: LINKED.manifestHash,
        dependencyManifestHashes: Array.isArray(hashes)
          ? [...hashes].sort()
          : [],
        bodyHash: hash("b0"),
        signerUserId: "alice",
        signerDeviceId: "device-1",
        signerKeyFingerprint: hash("f0"),
        signedAt: "2026-04-07T12:00:00.000Z",
        ...eventFields,
      },
    },
    documentManifest: LINKED,
    authorizingContainerPath: path,
    ...rest,
  };
};

/** A container that takes the first root's place below its own child. */
const LOOP = verified(
  {
    ...FIRST.state,
    parentContainerId: CHILD.state.containerId,
    parentManifestHash: CHILD.manifestHash,
  },
  "a9",
);
const FOREIGN_CHILD = verified(
  { ...CHILD.state, organizationId: "organization-2" },
  "a6",
);
const GROUP_LINKED = linkSet([GROUPED], "d4");
const grouped = (rest: Scene = {}) =>
  purge(
    { documentManifest: GROUP_LINKED, ...rest },
    { previousManifestHash: GROUP_LINKED.manifestHash },
    { documentManifestHash: GROUP_LINKED.manifestHash },
    [
      verified(
        {
          ...GROUPED.state,
          directGrants: [grant("group", "group-1", "admin")],
        },
        "a7",
      ),
    ],
  );

const SCENES: readonly (readonly [string, Scene])[] = [
  ["a purge", purge()],
  ["a purge of the expected document", purge({ expectedDocumentId: DOCUMENT })],
  [
    "a purge through a root",
    purge({ documentManifest: linkSet([FIRST]) }, {}, {}, [FIRST]),
  ],
  [
    "a purge through a group as it was cited",
    grouped({ principalPolicies: [FORMER_MEMBER_POLICY] }),
  ],
  [
    "a purge through a group the signer joined",
    grouped({ principalPolicies: [MEMBER_POLICY] }),
  ],
  ["a purge through a group without its policy", grouped()],
  [
    "a body that is null",
    { ...purge(), event: { eventHash: EVENT_HASH, body: null, event: {} } },
  ],
  ["a body of a link", purge({}, {}, { eventType: "document.link" })],
  [
    "a body without a path",
    purge({}, {}, { authorizingContainerManifestHashes: [] }),
  ],
  ["an event of a link", purge({}, { eventType: "document.link" })],
  ["an event on a container", purge({}, { objectKind: "container" })],
  [
    "a purge of another document than expected",
    purge({ expectedDocumentId: "document-2" }),
  ],
  [
    "a purge of an expected document that is null",
    purge({ expectedDocumentId: null }),
  ],
  ["an event on another document", purge({}, { objectId: "document-2" })],
  [
    "an event in another organization",
    purge({}, { organizationId: "organization-2" }),
  ],
  [
    "an event after another manifest",
    purge({}, { previousManifestHash: hash("d9") }),
  ],
  ["an event after no manifest", purge({}, { previousManifestHash: null })],
  [
    "a body of another manifest",
    purge({}, {}, { documentManifestHash: hash("d9") }),
  ],
  [
    "a document linked twice",
    purge({ documentManifest: linkSet([CHILD, SECOND]) }),
  ],
  ["a document linked nowhere", purge({ documentManifest: linkSet([]) })],
  [
    "a document linked elsewhere",
    purge({ documentManifest: linkSet([SECOND]) }),
  ],
  [
    "a path that ends at another manifest",
    purge({}, {}, { containerManifestHash: hash("ff") }),
  ],
  [
    "an event that cites one more manifest",
    purge(
      {},
      {
        dependencyManifestHashes: [
          FIRST.manifestHash,
          CHILD.manifestHash,
          THIRD.manifestHash,
        ].sort(),
      },
    ),
  ],
  [
    "an event that cites another manifest",
    purge(
      {},
      {
        dependencyManifestHashes: [
          FIRST.manifestHash,
          THIRD.manifestHash,
        ].sort(),
      },
    ),
  ],
  [
    "an event with its citations out of order",
    purge(
      {},
      { dependencyManifestHashes: [CHILD.manifestHash, FIRST.manifestHash] },
    ),
  ],
  ["an event without citations", purge({}, { dependencyManifestHashes: [] })],
  ["no path", purge({ authorizingContainerPath: [] })],
  ["a path that is undefined", purge({ authorizingContainerPath: undefined })],
  ["a path that starts at a child", purge({}, {}, {}, [CHILD])],
  [
    "a path of other manifests",
    purge({ authorizingContainerPath: [FIRST, verified(CHILD.state, "af")] }),
  ],
  [
    "a path that crosses organizations",
    purge({ authorizingContainerPath: [FIRST, FOREIGN_CHILD] }),
  ],
  [
    "a path in another organization",
    purge(
      {
        documentManifest: linkSet([CHILD], "d1", {
          organizationId: "organization-2",
        }),
      },
      { organizationId: "organization-2" },
    ),
  ],
  [
    "a path that is not contiguous",
    purge({ documentManifest: linkSet([SECOND]) }, {}, {}, [FIRST, SECOND]),
  ],
  [
    "a path shorter than its body's",
    purge({ authorizingContainerPath: [FIRST] }),
  ],
  [
    "a path longer than its body's",
    purge({
      authorizingContainerPath: [
        FIRST,
        CHILD,
        verified(
          {
            ...CHILD.state,
            containerId: "container-grandchild",
            parentContainerId: CHILD.state.containerId,
          },
          "aa",
        ),
      ],
    }),
  ],
  [
    "a path that ends at another container",
    purge(
      {
        documentManifest: linkSet([SECOND]),
        authorizingContainerPath: [FIRST, CHILD],
      },
      {},
      { containerId: SECOND.state.containerId },
    ),
  ],
  [
    "a path that returns to its root",
    purge({ documentManifest: linkSet([FIRST]) }, {}, {}, [FIRST, CHILD, LOOP]),
  ],
  ["a signer who may only write", purge({}, { signerUserId: "bob" })],
  ["a signer who is not granted", purge({}, { signerUserId: "mallory" })],
  [
    "a root the signer may only read",
    purge({ documentManifest: linkSet([READER]) }, {}, {}, [READER]),
  ],
];

function caseOf([name, scene]: readonly [string, Scene]): KeyingVectorCase {
  const input = scene as unknown as VerifyDocumentPurgeEventInput;
  return {
    name: `${OP} of ${name}`,
    op: OP,
    args: { input: scene, crossing: documentPurgeEvidence(input) },
  };
}

test("document purge events answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "document/document_purge.jsonl",
    [
      "verifyDocumentPurgeEvent, which answers true for an event it accepts.",
      "`input` is what the verifier is handed and `crossing` what of it the",
      "core reads.",
      "Recorded from packages/crypto/src/keying/documentAccess at c03bd462e,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    SCENES.map(caseOf),
    {
      [OP]: async (args: { input: VerifyDocumentPurgeEventInput }) => {
        const result = await verifyDocumentPurgeEvent(args.input);
        if (!result.ok) throw result.error;
        return true;
      },
    },
    { ignoreCrossing: true },
  );
});
