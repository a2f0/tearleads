import { expect, test } from "bun:test";
import { verifyWriteHeader } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { createScenario } from "../../../../../test/helpers/data/ancestorCitationScenario";
import {
  authorizationTargetsForUpdate,
  documentWriteAuthorizationForHeader,
} from "./syncResponseAuthorization";
import { verifyHistoricalWriteDocument } from "./syncResponseAuthorization.testFixtures";

test("a new-to-device document head and its historical write retain cited ancestor authority", async () => {
  const scenario = await createScenario();
  const { mallory, child1, root1, root2 } = scenario;
  const database = await createTestExecSql("historical-write-authorization");
  try {
    const document = await verifyHistoricalWriteDocument(database.execSql, {
      root2,
      scenario,
      signer: mallory,
    });
    const { contentKeyBundle, targetHash } = document;
    // The current document head is accepted and pinned at its historical
    // citations despite the served root's later revocation. Distinguishing a
    // delayed honest head from a server-assisted later forgery is #1555 scope.
    expect(await document.pinnedManifestHash()).toBe(document.manifestHash);
    const authorization = await document.authorizationFor([
      root1.manifestHash,
      child1.manifestHash,
    ]);
    if (!authorization) throw new Error("Expected historical authorization");
    // An update served without its target set is refilled from the bundle
    // this sync expected; it authorizes only a header committing to that set.
    const plan = {
      documentId: document.documentId,
      documentWriterAuthorization: document.source,
      organizationId: document.organizationId,
      sourceContentKeyBundle: contentKeyBundle,
    };
    const refilled = authorizationTargetsForUpdate({}, plan);
    const refilledInput = {
      allowMissingAuthorization: false,
      authorizationTargets: refilled,
      contentKeyBundle,
      dependencyManifestHashes: [
        root1.manifestHash,
        child1.manifestHash,
      ].sort(),
      manifestHash: document.manifestHash,
      plan,
    };
    expect(
      await documentWriteAuthorizationForHeader({
        ...refilledInput,
        targetHash,
      }),
    ).toEqual(authorization);
    await expect(
      documentWriteAuthorizationForHeader({
        ...refilledInput,
        targetHash: "a-target-hash-the-sync-did-not-expect",
      }),
    ).rejects.toThrow("write targets are not canonical");
    expect(
      authorization.authorizingContainerPaths
        .find((path) => path.at(-1)?.manifestHash === child1.manifestHash)
        ?.map((head) => head.manifestHash),
    ).toEqual([root1.manifestHash, child1.manifestHash]);
    expect(child1.state.directGrants).toEqual([]);
    const input = {
      header: await document.headerBy(mallory, [
        root1.manifestHash,
        child1.manifestHash,
      ]),
      expectedAccessManifestHash: document.manifestHash,
      expectedTargetHash: targetHash,
      writerPublicKey: mallory.keyPair.signingPublicKey,
    };
    expect(
      (
        await verifyWriteHeader({
          ...input,
          documentAuthorization: authorization,
        })
      ).ok,
    ).toBe(true);
    // Substituting paths without changing the signed citations is refused.
    for (const path of [[child1], [root2, child1]]) {
      const refused = await verifyWriteHeader({
        ...input,
        documentAuthorization: {
          ...authorization,
          authorizingContainerPaths: [path],
        },
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error.code).toBe("hash_mismatch");
    }
    // Matching signatures must still fail authority: root2 revoked Mallory,
    // and root1 alone does not reach the document's committed child target.
    for (const path of [[root2, child1], [root1]]) {
      const dependencyManifestHashes = path
        .map((head) => head.manifestHash)
        .sort();
      const citedAuthorization = await document.authorizationFor(
        dependencyManifestHashes,
      );
      if (!citedAuthorization) throw new Error("Expected cited authorization");
      const refused = await verifyWriteHeader({
        ...input,
        documentAuthorization: citedAuthorization,
        header: await document.headerBy(mallory, dependencyManifestHashes),
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok)
        expect(refused.error.code).toBe(
          path.length === 1 ? "object_mismatch" : "unauthorized",
        );
    }
  } finally {
    database.close();
  }
});
