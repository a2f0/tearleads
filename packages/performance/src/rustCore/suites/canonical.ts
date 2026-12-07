import {
  compareCanonicalStrings,
  computeKeyingDomainHash,
  type KeyingCanonicalJson,
  readKeyingCanonicalJson,
  serializeKeyingCanonicalJson,
  sha256Hex,
} from "@tearleads/crypto";
import { type BenchmarkSuite, crossCheck, type OperationSpec } from "../suite";

const SORT_COUNT = 1000;

function hash(label: string): string {
  return sha256Hex(`tearleads.benchmark.${label}`);
}

/** Shaped like a container access manifest state: the usual signed artifact. */
function representativeArtifact(): Record<string, KeyingCanonicalJson> {
  return {
    version: 1,
    containerId: "container-benchmark",
    organizationId: "organization-benchmark",
    epoch: 7,
    previousManifestHash: hash("previous-manifest"),
    eventHash: hash("event"),
    parentContainerId: "parent-container-benchmark",
    parentManifestHash: hash("parent-manifest"),
    metadataDocumentId: "metadata-document-benchmark",
    containerKeyEpochId: `tearleads.container-kek.v1.sha256:${hash("kek")}`,
    systemSlot: null,
    directGrants: Array.from({ length: 12 }, (_, index) => ({
      subjectType: index % 3 === 0 ? "group" : "user",
      subjectId: `subject-${index}`,
      accessLevel: index % 2 === 0 ? "write" : "read",
    })),
    referencedPrincipalHeads: Array.from({ length: 4 }, (_, index) => ({
      principalType: "group",
      principalId: `group-${index}`,
      version: index + 1,
      keyEpoch: 1,
      stateHash: hash(`group-state-${index}`),
      keyFingerprint: hash(`group-key-${index}`),
    })),
    referencedUserDeviceHeads: Array.from({ length: 8 }, (_, index) => ({
      userId: `user-${index}`,
      stateHash: hash(`user-device-state-${index}`),
      sequence: index + 1,
      keyEpoch: 1,
    })),
  };
}

async function prepare(): Promise<readonly OperationSpec[]> {
  const artifact = representativeArtifact();
  const serialized = serializeKeyingCanonicalJson(artifact);
  const reversed = Object.fromEntries(Object.entries(artifact).reverse());
  // Deterministic and unsorted, with shared prefixes like real identifiers.
  const unsorted = Array.from({ length: SORT_COUNT }, (_, index) =>
    hash(`sort-${index}`).slice(0, 4 + (index % 9)),
  );
  const sorted = [...unsorted].sort(compareCanonicalStrings);

  crossCheck(
    serializeKeyingCanonicalJson(
      readKeyingCanonicalJson(reversed, "benchmark artifact"),
    ) === serialized,
    "canonical JSON depends on the order the keys were inserted in",
  );
  crossCheck(
    (await computeKeyingDomainHash(
      "tearleads.keying.access-event-body",
      artifact,
    )) ===
      sha256Hex(
        serializeKeyingCanonicalJson({
          domain: "tearleads.keying.access-event-body",
          payload: artifact,
        }),
      ),
    "a keying domain hash is not SHA-256 of the canonical domain frame",
  );
  crossCheck(
    sorted.every(
      (value, index) => index === 0 || (sorted[index - 1] ?? "") <= value,
    ),
    "the canonical comparator does not sort in code-unit order",
  );

  return [
    {
      id: "canonical.serialize",
      group: "Canonical JSON",
      label: `Canonical JSON encode (${serialized.length.toLocaleString("en-US")} B artifact)`,
      iterationsPerSample: 3000,
      activeBackend: "js",
      runActive: () => {
        serializeKeyingCanonicalJson(artifact);
      },
    },
    {
      id: "canonical.read",
      group: "Canonical JSON",
      label: "Canonical JSON guard (same artifact)",
      iterationsPerSample: 24000,
      activeBackend: "js",
      runActive: () => {
        readKeyingCanonicalJson(artifact, "benchmark artifact");
      },
    },
    {
      id: "canonical.domain-hash",
      group: "Keying hash",
      label: "Domain-separated keying hash (same artifact)",
      iterationsPerSample: 1500,
      activeBackend: "js",
      runActive: async () => {
        await computeKeyingDomainHash(
          "tearleads.keying.access-event-body",
          artifact,
        );
      },
    },
    {
      id: "canonical.ordering-sort-1000",
      group: "Canonical ordering",
      label: "Canonical ordering sort (1,000 strings)",
      iterationsPerSample: 450,
      activeBackend: "js",
      runActive: () => {
        [...unsorted].sort(compareCanonicalStrings);
      },
    },
  ];
}

/** Slice 2A: canonical JSON, ordering, and domain hashes behind `CanonicalService`. */
export const canonicalSuite: BenchmarkSuite = {
  id: "canonical",
  label: "Canonical framing",
  prepare,
};
