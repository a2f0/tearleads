import { expect, test } from "bun:test";
import type { VerifyDocumentLinkSetManifestInput } from "../access/accessManifestVerificationTypes";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import { verifyDocumentLinkSetManifest } from "./documentAccess";
import { normalizeDocumentAccessEventBody } from "./documentAccessBody";
import {
  DOCUMENT,
  eventOf,
  expecting,
  FIRST,
  hashesOf,
  linkBody,
  linkSet,
  SECOND,
  stateAfter,
} from "./documentAccessVectors.testFixtures";

const LINKED = linkSet([FIRST]);
const linkedContainerIds = [FIRST, SECOND]
  .map(({ state }) => state.containerId)
  .sort();

function rewrap() {
  return [
    {
      blobId: "blob",
      contentKeyEpoch: 1,
      targets: linkedContainerIds.map((containerId) => ({
        bindingId: "binding",
        documentId: DOCUMENT,
        containerId,
        containerManifestHash: "c".repeat(64),
        containerKeyEpochId: `${containerId}-key`,
        containerKeyEpoch: 1,
        wrappedKey: "encrypted-key",
        wrappingMetadata: { suite: "test" },
      })),
    },
  ];
}

const body = (blobRewraps: unknown) => ({
  ...linkBody(SECOND),
  blobRewraps,
});

/** The second link of a document, signed with `blobRewraps`. */
async function linkWith(blobRewraps: unknown) {
  const scene = await expecting(
    {
      event: eventOf(body(blobRewraps), {
        previousManifestHash: LINKED.manifestHash,
        dependencyManifestHashes: hashesOf(FIRST, SECOND),
      }),
      previousManifest: LINKED,
      authorizingContainerPaths: [[FIRST]],
      targetContainerPath: [SECOND],
    },
    stateAfter(LINKED, linkedContainerIds),
  );
  return verifyDocumentLinkSetManifest(
    scene as unknown as VerifyDocumentLinkSetManifestInput,
  );
}

async function refusalOf(blobRewraps: unknown): Promise<string> {
  const result = await linkWith(blobRewraps);
  return result.ok ? "" : result.error.message;
}

test("signed rewrap targets stay within their document and cover each resulting link", async () => {
  expect((await linkWith(rewrap())).ok).toBe(true);
  // Two bindings of one blob, each wrapped for every linked container.
  const twoBindings = rewrap().map((entry) => ({
    ...entry,
    targets: [
      ...entry.targets,
      ...entry.targets.map((target) => ({ ...target, bindingId: "other" })),
    ],
  }));
  expect((await linkWith(twoBindings)).ok).toBe(true);
  const wrongDocument = rewrap();
  for (const entry of wrongDocument)
    for (const target of entry.targets) target.documentId = "other-document";
  expect(await refusalOf(wrongDocument)).toContain("signed document scope");
  const wrongContainer = rewrap();
  // One target: two of one binding and container are refused as a repeat
  // before their scope is read.
  for (const entry of wrongContainer)
    for (const target of entry.targets.slice(0, 1))
      target.containerId = "unlinked";
  expect(await refusalOf(wrongContainer)).toContain("signed document scope");
  const missing = rewrap().map((entry) => ({
    ...entry,
    targets: entry.targets.slice(1),
  }));
  expect(await refusalOf(missing)).toContain("lacks a linked-container target");
});

test("rewrap bodies reject omissions, duplicate blobs, and duplicate targets", () => {
  const normalize = (blobRewraps: unknown) =>
    normalizeDocumentAccessEventBody(
      body(blobRewraps) as unknown as KeyingCanonicalJson,
    ).blobRewraps;
  expect(() => normalize(undefined)).toThrow();
  expect(() => normalize([...rewrap(), ...rewrap()])).toThrow("repeats a blob");
  const duplicateTargets = rewrap().map((entry) => ({
    ...entry,
    targets: [...entry.targets, ...entry.targets],
  }));
  expect(() => normalize(duplicateTargets)).toThrow("repeats a target");
  expect(normalize([])).toEqual([]);
});
