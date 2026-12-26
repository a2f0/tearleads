import { expect, test } from "bun:test";
import { createReferencedUserDeviceHead } from "../containerKek/containerUserRecipientKey.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import {
  createRekeyBody,
  createSingleUserContainerFixture,
  userGrant,
  verifyContainerNextTransition,
} from "./containerAccessScenario.testFixtures";

async function createWriterRekeyContainer(containerId: string) {
  const writerUserId = "writer-user";
  const { container: previous, signer: writerSigning } =
    await createSingleUserContainerFixture({
      containerId,
      containerKeyEpochId: "container-key-epoch-1",
      userId: writerUserId,
      accessLevel: "write",
    });
  return { previous, writerSigning, writerUserId };
}

test("verifyContainerAccessManifest accepts writer rekeys without grant changes", async () => {
  const { previous, writerSigning, writerUserId } =
    await createWriterRekeyContainer("container-rekey");
  const body = createRekeyBody(previous);
  const { result } = await verifyContainerNextTransition({
    previous,
    body,
    signer: writerSigning,
    signerUserId: writerUserId,
    stateOverrides: {
      containerKeyEpochId: body.containerKeyEpochId,
      containerKeyPublicKey: body.containerKeyPublicKey,
    },
  });

  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value.state.directGrants).toEqual(
      previous.state.directGrants,
    );
    expect(result.value.state.containerKeyEpochId).toBe(
      "container-key-epoch-2",
    );
  }
});

test("verifyContainerAccessManifest rejects rekeys that change grants", async () => {
  const aliceUserId = "alice-user";
  const { previous, writerSigning, writerUserId } =
    await createWriterRekeyContainer("container-forged-rekey");
  const body = createRekeyBody(previous);
  const { result } = await verifyContainerNextTransition({
    previous,
    body,
    signer: writerSigning,
    signerUserId: writerUserId,
    stateOverrides: {
      containerKeyEpochId: body.containerKeyEpochId,
      containerKeyPublicKey: body.containerKeyPublicKey,
      directGrants: [
        ...previous.state.directGrants,
        userGrant(aliceUserId, "read"),
      ],
      referencedUserDeviceHeads: [
        ...previous.state.referencedUserDeviceHeads,
        await createReferencedUserDeviceHead(aliceUserId),
      ],
    },
  });

  expectVerificationError(result, "hash_mismatch");
});

test("verifyContainerAccessManifest rejects rekeys that reuse the current KEK epoch", async () => {
  const { previous, writerSigning, writerUserId } =
    await createWriterRekeyContainer("container-stale-rekey");
  const body = createRekeyBody(previous, {
    containerKeyEpochId: previous.state.containerKeyEpochId ?? "",
  });
  const { result } = await verifyContainerNextTransition({
    previous,
    body,
    signer: writerSigning,
    signerUserId: writerUserId,
  });

  expectVerificationError(result, "key_epoch_reuse");
});

test("verifyContainerAccessManifest rejects rekeys that reuse the wrapping key", async () => {
  const { previous, writerSigning, writerUserId } =
    await createWriterRekeyContainer("container-reused-wrapping-key");
  // A fresh epoch id, but the wrapping key of the epoch being retired.
  // Descendants wrap to the published key without holding this container's
  // material, so accepting this would let the retired KEK's holder open every
  // child key minted afterwards — the rotation would not actually revoke.
  const retiredPublicKey = previous.state.containerKeyPublicKey;
  if (!retiredPublicKey) throw new Error("fixture needs a wrapping key");
  const body = createRekeyBody(previous, {
    containerKeyPublicKey: retiredPublicKey,
  });
  const { result } = await verifyContainerNextTransition({
    previous,
    body,
    signer: writerSigning,
    signerUserId: writerUserId,
    stateOverrides: {
      containerKeyEpochId: body.containerKeyEpochId,
      containerKeyPublicKey: body.containerKeyPublicKey,
    },
  });

  expectVerificationError(result, "key_epoch_reuse");
});
