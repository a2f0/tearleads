import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS } from "@tearleads/validators/util";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
} from "../../signing/generateKeyPair";
import { hash } from "../containerAccess/containerAccessVectors.testFixtures";
import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import {
  DOCUMENT,
  FIRST,
  linkSet,
} from "../documentAccess/documentAccessVectors.testFixtures";
import {
  computeContentRecordNonceDomainHash,
  verifyWriteHeader,
} from "./writeHeader";
import {
  buildAuthorizedContainerChains,
  type CrossingContainerNode,
  createVectorWriteHeaderFields,
  defaultVectorNonceDomain,
  recordWriteHeaderCoreMethods,
} from "./writeHeaderScenario.testFixtures";
import type { VerifyWriteHeaderInput } from "./writeHeaderTypes";

/*
 * The largest header a document's writer signs: it cites 6,400 container
 * manifests, the 64 paths of 100 that authorize it. It and its paths cross
 * into `@tearleads/core` in one verification.
 */

const WRITER_PUBLIC_KEY = new Uint8Array(ML_DSA87_PUBLIC_KEY_BYTES).fill(13);

test("the largest header a document's writer signs verifies with its paths", async () => {
  const paths = buildAuthorizedContainerChains(64, 100);
  const leaves = paths.map((path) => path.at(-1) ?? FIRST);
  const documentManifest = linkSet(leaves, "d7");
  const targetHash = hash("77");
  const domain = defaultVectorNonceDomain();
  const dependencyManifestHashes = paths
    .flat()
    .map(({ manifestHash }) => manifestHash)
    .sort();
  const baseFields = await createVectorWriteHeaderFields({
    dependencyManifestHashes,
    accessManifestHash: documentManifest.manifestHash,
    targetHash,
    writerPublicKey: WRITER_PUBLIC_KEY,
  });
  const header = {
    ...baseFields,
    nonceDomainHash: await computeContentRecordNonceDomainHash(domain),
    signature: bytesToBase64(new Uint8Array(ML_DSA87_SIGNATURE_BYTES)),
  };
  expect(dependencyManifestHashes).toHaveLength(
    MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
  );
  // About 430 KiB: within what one artifact may be, with its paths beside it.
  const length = JSON.stringify(header).length;
  expect(length).toBeGreaterThan(420 * 1024);
  expect(length).toBeLessThan(MAX_KEYING_ARTIFACT_JSON_LENGTH);
  const input = (
    authorizingContainerPaths: CrossingContainerNode[][],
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
  const methods = await recordWriteHeaderCoreMethods(async () => {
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
