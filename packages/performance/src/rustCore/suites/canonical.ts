import {
  type CanonicalServiceClient,
  createCanonicalServiceClient,
} from "@tearleads/core";
import {
  bytesToHex,
  compareCanonicalStrings,
  computeKeyingDomainHash,
  type KeyingCanonicalJson,
  readKeyingCanonicalJson,
  serializeKeyingCanonicalJson,
  sha256Hex,
} from "@tearleads/crypto";
import {
  type BenchmarkSuite,
  crossCheck,
  type OperationSpec,
  type SuiteContext,
} from "../suite";

const SORT_COUNT = 1000;
const DOMAIN = "tearleads.keying.access-event-body";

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

/** `@tearleads/crypto` and `@tearleads/core` agree on the artifact. */
function checkAgainstCore(
  canonical: CanonicalServiceClient,
  artifactJson: string,
  expected: { readonly serialized: string; readonly domainHash: string },
): void {
  const serialized = canonical.canonicalizeJson({ json: artifactJson });
  crossCheck(
    serialized.outcome.case === "canonicalJson" &&
      serialized.outcome.value === expected.serialized,
    "canonical JSON differs between @tearleads/crypto and @tearleads/core",
  );
  const hashed = canonical.keyingDomainHash({
    domain: DOMAIN,
    json: artifactJson,
  });
  crossCheck(
    hashed.outcome.case === "digest" &&
      bytesToHex(hashed.outcome.value) === expected.domainHash,
    "a keying domain hash differs between @tearleads/crypto and @tearleads/core",
  );
}

async function prepare({
  transport,
}: SuiteContext): Promise<readonly OperationSpec[]> {
  const canonical = createCanonicalServiceClient(transport);
  const artifact = representativeArtifact();
  // What `@tearleads/crypto` hands the core: the artifact as a JSON text.
  const artifactJson = JSON.stringify(artifact);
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
  const domainHash = await computeKeyingDomainHash(DOMAIN, artifact);
  crossCheck(
    domainHash ===
      sha256Hex(
        serializeKeyingCanonicalJson({ domain: DOMAIN, payload: artifact }),
      ),
    "a keying domain hash is not SHA-256 of the canonical domain frame",
  );
  checkAgainstCore(canonical, artifactJson, { serialized, domainHash });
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
      activeBackend: "rust-wasm",
      runActive: () => {
        serializeKeyingCanonicalJson(artifact);
      },
      runRust: () => {
        canonical.canonicalizeJson({ json: artifactJson });
      },
    },
    {
      id: "canonical.read",
      group: "Canonical JSON",
      label: "Canonical JSON guard (same artifact)",
      iterationsPerSample: 24000,
      // Stays JavaScript: see the note on the suite.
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
      activeBackend: "rust-wasm",
      runActive: async () => {
        await computeKeyingDomainHash(DOMAIN, artifact);
      },
      runRust: () => {
        canonical.keyingDomainHash({ domain: DOMAIN, json: artifactJson });
      },
    },
    {
      id: "canonical.ordering-sort-1000",
      group: "Canonical ordering",
      label: "Canonical ordering sort (1,000 strings)",
      iterationsPerSample: 450,
      // Stays JavaScript: see the note on the suite.
      activeBackend: "js",
      runActive: () => {
        [...unsorted].sort(compareCanonicalStrings);
      },
    },
  ];
}

/**
 * Slice 2A: canonical JSON and domain hashes on `CanonicalService`.
 *
 * Two operations stay JavaScript and have no Rust arm:
 *
 * - The canonical JSON guard judges a JavaScript value (a cycle, a hole, an
 *   object that is not plain), which a JSON text handed to the core cannot
 *   carry.
 * - Ordering is a comparator inside `Array.prototype.sort`. A call into the
 *   core per comparison costs more than the comparison, and a bulk sort has to
 *   carry the strings both ways: encoding and decoding 1,000 of them as
 *   Protobuf took 96 microseconds on the machine that sorted them with the
 *   comparator in 170 and with the default sort, which is the same code-unit
 *   order, in 20. The core has its own comparator for what it sorts itself.
 */
export const canonicalSuite: BenchmarkSuite = {
  id: "canonical",
  label: "Canonical framing",
  prepare,
};
