import { expect, test } from "bun:test";
import { openContainerKekKeyring } from "../containerKek/containerKekKeyring";
import { unwrapContainerKekPredecessorBridge } from "../containerKek/containerKekPredecessor";
import {
  CONTAINER_KEK_KEYRING_SEAL_SUITE,
  CONTAINER_KEK_PREDECESSOR_WRAP_SUITE,
} from "../containerKek/containerKekTypes";
import { openDocumentContentKeyKeyring } from "../documentContentKey/documentContentKeyKeyring";
import { unwrapDocumentContentKeyPredecessorBridge } from "../documentContentKey/documentContentKeyPredecessor";
import {
  DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
  DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
} from "../documentContentKey/documentContentKeyTypes";

/*
 * Keys as they are stored: epoch 1 sealed under epoch 2, recorded at
 * b3a8ab950 and not to be recorded again. Sealing and opening share their
 * additional data and derived keys, so after a change to either they still
 * agree with each other. Only a key sealed before the change shows that the
 * stored ones no longer open.
 */
const FIRST_KEY = new Uint8Array(32).fill(1);
const SECOND_KEY = new Uint8Array(32).fill(2);

const containerId = "sealed-format-container";
const FIRST_EPOCH_ID =
  "tearleads.container-kek.v2.sha256:9dcb332a603e759b9c68d65ecb00c8dfd44607807892d7e4451d5bb5ade3d376";
const SECOND_EPOCH_ID =
  "tearleads.container-kek.v2.sha256:ebdb70977f03f05e1794681dbb63e192bafe381ad7ecdd8bbec7a606f459a19b";

const documentId = "sealed-format-document";
const FIRST_COMMITMENT =
  "5961089e69146521bac5fa453e6aa6e025dd95a916d290532a632bffc476b9df";
const SECOND_COMMITMENT =
  "2769125566d49e2ac88e588d4aab73dd1ed8e6ec01fa324bf7cb55992df64203";

test("a stored container keyring still opens", async () => {
  const opened = await openContainerKekKeyring({
    keyEpoch: 2,
    keyring: {
      version: 1,
      sealingSuite: CONTAINER_KEK_KEYRING_SEAL_SUITE,
      containerId,
      containerKeyEpochId: SECOND_EPOCH_ID,
      iv: "wV+yhjy/EDIJo91x",
      sealed:
        "gjzjEN/pk1xgfoT7R1lha5ULWywhAOO56nbcLqCzRLwps6reynDdkamwWehFX3LMRGQ7Fqa+Sk7B7MrLBCVIXhbZtV4SsugW7uOJ+bQZvSn88zZD73l43g==",
    },
    successorContainerKey: SECOND_KEY,
  });
  expect(opened).toEqual([
    { containerKeyEpochId: FIRST_EPOCH_ID, keyMaterial: FIRST_KEY },
  ]);
});

test("a stored container predecessor bridge still opens", async () => {
  const opened = await unwrapContainerKekPredecessorBridge({
    bridge: {
      version: 1,
      wrappingSuite: CONTAINER_KEK_PREDECESSOR_WRAP_SUITE,
      containerId,
      predecessorContainerKeyEpochId: FIRST_EPOCH_ID,
      successorContainerKeyEpochId: SECOND_EPOCH_ID,
      iv: "k6dAu+UBIMkkLvlx",
      wrappedKey:
        "C6uuYCsArMyTTsof9GSsDNVuEwituWfKR6WfO46TTCMPgfHr1m1oCG+OagoVt7Y3",
    },
    successorContainerKey: SECOND_KEY,
  });
  expect(opened).toEqual(FIRST_KEY);
});

test("a stored document keyring still opens", async () => {
  const opened = await openDocumentContentKeyKeyring({
    contentKeyEpoch: 2,
    keyring: {
      version: 1,
      sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
      documentId,
      contentKeyEpoch: 2,
      contentKeyCommitment: SECOND_COMMITMENT,
      iv: "rs7ZDeA2keYQSuH/",
      sealed:
        "JnpxoAm/XECcRGQlFA8XU2HXFWWjTIlbDBPgnM9ap2ytbNvtAw5ZffhqqnFjBaUCZg/x3d6e+JTjBX/lRbInCqprn6/CX1HS210YPrffBUKoHKzk0TPDIQ==",
    },
    successorContentKey: SECOND_KEY,
  });
  expect(opened).toEqual([
    {
      contentKeyEpoch: 1,
      contentKeyCommitment: FIRST_COMMITMENT,
      keyMaterial: FIRST_KEY,
    },
  ]);
});

test("a stored document predecessor bridge still opens", async () => {
  const opened = await unwrapDocumentContentKeyPredecessorBridge({
    bridge: {
      version: 1,
      wrappingSuite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
      documentId,
      predecessorEpoch: 1,
      predecessorCommitment: FIRST_COMMITMENT,
      successorEpoch: 2,
      successorCommitment: SECOND_COMMITMENT,
      iv: "DHz39XuRla+sPGvK",
      wrappedKey:
        "uI00EN0cd4UUflhK5Yavur0G2lElh39ucRLpTZjni8ilVodB2z+RUxShMr/xcxKf",
    },
    successorContentKey: SECOND_KEY,
    expectedPredecessorCommitment: FIRST_COMMITMENT,
  });
  expect(opened).toEqual(FIRST_KEY);
});
