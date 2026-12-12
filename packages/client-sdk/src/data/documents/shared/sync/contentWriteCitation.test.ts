import { expect, test } from "bun:test";
import {
  generateSigningSeedAndKeyPair,
  verifyWriteHeader,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  createScenario,
  grantBy,
} from "../../../../../test/helpers/data/ancestorCitationScenario";
import { verifyHistoricalWriteDocument } from "./syncResponseAuthorization.testFixtures";

test("historical content writes retain a grant added after the leaf parent pin", async () => {
  const scenario = await createScenario();
  const { alice, child1, root1 } = scenario;
  const writer = { userId: "wendy", keyPair: generateSigningSeedAndKeyPair() };
  const root2 = await grantBy({
    cited: [root1.manifestHash],
    previous: root1,
    signer: alice,
    subjectId: writer.userId,
  });
  const database = await createTestExecSql("historical-write-authorization");
  try {
    const document = await verifyHistoricalWriteDocument(database.execSql, {
      root2,
      scenario,
      signer: alice,
    });
    expect(await document.pinnedManifestHash()).toBe(document.manifestHash);
    const authorization = await document.authorizationFor([
      root2.manifestHash,
      child1.manifestHash,
    ]);
    if (!authorization) throw new Error("Expected historical authorization");
    const input = {
      header: await document.headerBy(writer, [
        root2.manifestHash,
        child1.manifestHash,
      ]),
      expectedAccessManifestHash: document.manifestHash,
      expectedTargetHash: document.targetHash,
      writerPublicKey: writer.keyPair.signingPublicKey,
    };
    // The API commits this valid write through the newly granted ancestor.
    const committed = await verifyWriteHeader({
      ...input,
      documentAuthorization: {
        ...authorization,
        authorizingContainerPaths: [[root2, child1]],
      },
    });
    expect(committed.ok).toBe(true);
    // Once the child advances, the SDK must still use that write-time path.
    const imported = await verifyWriteHeader({
      ...input,
      documentAuthorization: authorization,
    });
    expect(imported.ok).toBe(true);
  } finally {
    database.close();
  }
});
