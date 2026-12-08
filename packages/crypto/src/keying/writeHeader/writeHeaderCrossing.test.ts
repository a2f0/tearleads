import { expect, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import { MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS } from "@tearleads/validators/util";
import { toFingerprint } from "../../primitives/fingerprint";
import { pqcClient } from "../../primitives/pqcClient";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
} from "../../signing/generateKeyPair";
import {
  grant,
  hash,
  ORGANIZATION,
} from "../containerAccess/containerAccessVectors.testFixtures";
import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import {
  DOCUMENT,
  FIRST,
  linkSet,
  type Scene,
} from "../documentAccess/documentAccessVectors.testFixtures";
import {
  computeContentRecordNonceDomainHash,
  verifyWriteHeader,
} from "./writeHeader";
import type { VerifyWriteHeaderInput } from "./writeHeaderTypes";

/*
 * The largest header a document's writer signs: it cites 6,400 container
 * manifests, the 64 paths of 100 that authorize it. It and its paths cross
 * into `@tearleads/core` in one verification.
 */

const WRITER_PUBLIC_KEY = new Uint8Array(ML_DSA87_PUBLIC_KEY_BYTES).fill(13);

interface Container {
  readonly state: Scene & { readonly containerId: string };
  readonly manifestHash: string;
}

function chainsOf(chains: number, depth: number): Container[][] {
  return Array.from({ length: chains }, (_, chain) => {
    const path: Container[] = [];
    for (let level = 0; level < depth; level += 1) {
      const parent = path.at(-1);
      path.push({
        state: {
          ...FIRST.state,
          containerId: `chain-${chain}-level-${level}`,
          parentContainerId: parent?.state.containerId ?? null,
          parentManifestHash: parent?.manifestHash ?? null,
          directGrants: level === 0 ? [grant("user", "alice")] : [],
        },
        manifestHash: (chain * depth + level + 1)
          .toString(16)
          .padStart(64, "0"),
      });
    }
    return path;
  });
}

async function verifying(run: () => Promise<void>): Promise<string[]> {
  const methods: string[] = [];
  const original = defaultCoreTransport.dispatch.bind(defaultCoreTransport);
  const dispatch = spyOn(defaultCoreTransport, "dispatch").mockImplementation(
    (envelope) => {
      // A request names its method first: a tag, a length under 128, and
      // the name. The transport reuses the buffer, so it is read now.
      const name = envelope.subarray(2, 2 + (envelope[1] ?? 0));
      methods.push(new TextDecoder().decode(name).split("/")[1] ?? "");
      return original(envelope);
    },
  );
  const signature = spyOn(pqcClient, "mlDsa87Verify").mockImplementation(
    () => ({
      $typeName: "tearleads.core.v1.MlDsa87VerifyResponse",
      valid: true,
    }),
  );
  try {
    await run();
    return methods;
  } finally {
    dispatch.mockRestore();
    signature.mockRestore();
  }
}

test("the largest header a document's writer signs verifies with its paths", async () => {
  const paths = chainsOf(64, 100);
  const leaves = paths.map((path) => path.at(-1) ?? FIRST);
  const documentManifest = linkSet(leaves, "d7");
  const targetHash = hash("77");
  const domain = {
    version: 1 as const,
    organizationId: ORGANIZATION,
    objectKind: "document" as const,
    objectId: DOCUMENT,
    contentKeyEpoch: 1,
    encryptionSuite: "aes-256-gcm-hkdf-sha256-record-key" as const,
    contentRecordId: "11111111-1111-4111-8111-111111111111",
  };
  const header = {
    ...domain,
    dependencyManifestHashes: paths
      .flat()
      .map(({ manifestHash }) => manifestHash)
      .sort(),
    accessManifestHash: documentManifest.manifestHash,
    targetHash,
    nonceDomainHash: await computeContentRecordNonceDomainHash(domain),
    metadataHash: hash("e1"),
    ciphertextHash: hash("e2"),
    writerUserId: "alice",
    writerDeviceId: "device-1",
    writerKeyFingerprint: await toFingerprint(WRITER_PUBLIC_KEY),
    signedAt: "2026-04-25T12:00:00.000Z",
    signature: bytesToBase64(new Uint8Array(ML_DSA87_SIGNATURE_BYTES)),
  };
  expect(header.dependencyManifestHashes).toHaveLength(
    MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
  );
  // About 430 KiB: within what one artifact may be, with its paths beside it.
  const length = JSON.stringify(header).length;
  expect(length).toBeGreaterThan(420 * 1024);
  expect(length).toBeLessThan(MAX_KEYING_ARTIFACT_JSON_LENGTH);
  const input = (
    authorizingContainerPaths: Container[][],
    writerUserId = "alice",
  ) =>
    ({
      header: { ...header, writerUserId },
      writerPublicKey: WRITER_PUBLIC_KEY,
      expectedTargetHash: targetHash,
      documentAuthorization: {
        documentManifest,
        documentKekTargets: {
          documentId: DOCUMENT,
          linkSetManifestHash: documentManifest.manifestHash,
          documentKeyTargetHash: targetHash,
          targets: leaves.map(({ state, manifestHash }) => ({
            containerId: state.containerId,
            containerManifestHash: manifestHash,
          })),
        },
        authorizingContainerPaths,
      },
    }) as unknown as VerifyWriteHeaderInput;
  const refusalOf = async (candidate: VerifyWriteHeaderInput) => {
    const result = await verifyWriteHeader(candidate);
    return result.ok ? "" : result.error.message;
  };
  // A historical reader hands over a path for every manifest the header
  // cites: 6,400 paths, each the first containers of one of the 64.
  const everyPrefix = paths.flatMap((path) =>
    path.map((_, depth) => path.slice(0, depth + 1)),
  );
  expect(everyPrefix).toHaveLength(MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS);
  const methods = await verifying(async () => {
    expect(await refusalOf(input(paths))).toBe("");
    expect(await refusalOf(input(everyPrefix))).toBe("");
    // The same rules decide paths that cross as hashes.
    expect(await refusalOf(input(paths, "mallory"))).toBe(
      "write header signer lacks write access through a committed linked container target",
    );
    const [first = [], ...rest] = paths;
    expect(await refusalOf(input([first.slice(1), ...rest]))).toBe(
      "write header does not cite its complete authorizing container paths",
    );
    const unrooted = [
      first.map((head, level) =>
        level === 0
          ? { ...head, state: { ...head.state, parentContainerId: "x" } }
          : head,
      ),
      ...rest,
    ];
    expect(await refusalOf(input(unrooted))).toBe(
      "write header path must start at a root",
    );
  });
  expect(
    methods.filter((method) => method === "VerifyWriteHeader"),
  ).toHaveLength(5);
}, 120_000);
