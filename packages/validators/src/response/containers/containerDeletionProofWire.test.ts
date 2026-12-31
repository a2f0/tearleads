import { expect, test } from "bun:test";
import {
  createAccessManifestBundle,
  createContainerWriterProjectionResponse,
  jsonRoundTrip,
} from "../../operation/openapi/openApiTestFixtures";
import { toServedAccessManifestBundle } from "../../util";
import {
  decodeContainerWriterProjectionBatch,
  encodeContainerWriterProjectionBatch,
} from "../writerProjectionBatchWire";
import {
  acceptDecodedProjection,
  heldBundlesUsedBy,
  heldDirectoriesUsedBy,
  isRejectedDecodedProjection,
  rejectDecodedProjection,
} from "../writerProjectionWire";

const DIRECTORY_HASH = "d".repeat(64);
const DIRECTORY = { ciphertext: "directory-of-a-deletion" };

const bundle = (manifestHash: string) => ({
  ...createAccessManifestBundle(),
  manifestHash,
});

function deletedFolder() {
  const { containerId, organizationId } =
    createContainerWriterProjectionResponse();
  const deletion = {
    body: { authorizingContainerManifestHashes: ["root", "deleted"] },
    containerManifestHistory: [bundle("deleted-genesis")],
    event: { eventType: "container.delete" },
    organizationId,
    path: [bundle("root"), bundle("deleted")],
  };
  const policyEvidence = {
    groups: [],
    organization: null,
    organizationPayloads: [
      {
        payload: DIRECTORY,
        reference: {
          keyEpoch: 1,
          keyFingerprint: "fingerprint",
          principalId: organizationId,
          principalType: "organization" as const,
          stateHash: DIRECTORY_HASH,
          version: 1,
        },
      },
    ],
  };
  const failure = {
    code: "container_not_found" as const,
    error: "Container not found",
    status: 404 as const,
  };
  const encode = (known: readonly string[] = [], directories = known) =>
    jsonRoundTrip(
      encodeContainerWriterProjectionBatch({
        heldDirectories: new Set(directories),
        known: new Set(known),
        policyEvidenceByOrganization: { [organizationId]: policyEvidence },
        results: [{ containerId, deletion, failure }],
      }),
    );
  return { containerId, deletion, encode, failure, policyEvidence };
}

function deletionOf(
  ...input: Parameters<typeof decodeContainerWriterProjectionBatch>
) {
  const [item] = decodeContainerWriterProjectionBatch(...input) ?? [];
  return item && "failure" in item ? item.deletion : undefined;
}

test("a proof comes back with its manifests and its policy evidence", () => {
  const { containerId, deletion, encode, failure, policyEvidence } =
    deletedFolder();
  expect(decodeContainerWriterProjectionBatch(encode())).toEqual([
    { containerId, deletion: { ...deletion, policyEvidence }, failure },
  ]);
});

test("a proof without a manifest or its policy evidence is refused", () => {
  const { encode } = deletedFolder();
  for (const field of ["bundles", "policyEvidenceByOrganization"]) {
    const wire = Object(encode());
    Reflect.set(wire, field, {});
    expect(decodeContainerWriterProjectionBatch(wire)).toBeNull();
  }
});

test("a refused proof refuses what its reader had kept", () => {
  const { encode } = deletedFolder();
  const root = toServedAccessManifestBundle(bundle("root"));
  const older = toServedAccessManifestBundle(bundle("deleted-genesis"));
  const wire = encode(["root", "deleted-genesis"], [DIRECTORY_HASH]);
  const decode = () =>
    deletionOf(
      wire,
      new Map([
        ["root", structuredClone(root)],
        ["deleted-genesis", structuredClone(older)],
        ["not-cited", toServedAccessManifestBundle(bundle("not-cited"))],
      ]),
      new Map(),
      new Map([[DIRECTORY_HASH, structuredClone(DIRECTORY)]]),
    );
  const first = decode();
  const second = decode();
  if (!first || !second) throw new Error("proof did not decode");
  expect(heldBundlesUsedBy(first)).toEqual([root, older]);
  expect(heldDirectoriesUsedBy(first)).toEqual([
    { payload: DIRECTORY, stateHash: DIRECTORY_HASH },
  ]);
  expect(isRejectedDecodedProjection(second)).toBe(false);
  rejectDecodedProjection(first);
  expect(isRejectedDecodedProjection(second)).toBe(true);
  // Refused bytes count for the whole process, so also for other test files.
  acceptDecodedProjection(second);
  expect(isRejectedDecodedProjection(decode())).toBe(false);
});
