import { expect, test } from "bun:test";
import { generateKemSeedAndKeyPair } from "../../encapsulation/generateKeyPair";
import { generateUserDeviceKeys } from "../../identity/userDeviceKeys";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { assertContainerUserDeviceReferencesProgress } from "../containerAccess/containerUserDeviceReferences";
import { resolveContainerUserRecipientKey } from "../containerKek/containerUserRecipientKey";
import {
  deriveUserRecipientKeyEpochId,
  parseUserRecipientKeyEpochId,
  referencedUserDeviceHeadFromProgress,
  userDeviceChainMatchesReference,
} from "./userDeviceHead";
import { UserDeviceChainFixture } from "./userDeviceState.testFixtures";

test("userDeviceChainMatchesReference resolves epoch keys and rejects mismatched epochs or states", async () => {
  const userId = crypto.randomUUID();
  const rootSigning = generateSigningSeedAndKeyPair();
  const rootRecovery = generateKemSeedAndKeyPair();
  const fixture = new UserDeviceChainFixture({
    identity: {
      userId,
      rootSigningPublicKey: rootSigning.signingPublicKey,
      rootRecoveryPublicKey: rootRecovery.publicKey,
    },
    rootRecoveryKeyPair: rootRecovery,
    rootSigningKeyPair: rootSigning,
  });

  const laptop = generateUserDeviceKeys();
  const phone = generateUserDeviceKeys();

  const v1 = await fixture.apply({ add: [laptop] });
  const head1 = referencedUserDeviceHeadFromProgress(v1.progress);
  expect(head1.userKeyEpoch).toBe(1);

  const v2 = await fixture.apply({ add: [phone] });
  const head2 = referencedUserDeviceHeadFromProgress(v2.progress);
  expect(head2.userKeyEpoch).toBe(1);
  expect(head2.keyFingerprint).toBe(head1.keyFingerprint);

  const v3 = await fixture.apply({ remove: [phone] });
  const head3 = referencedUserDeviceHeadFromProgress(v3.progress);
  expect(head3.userKeyEpoch).toBe(2);
  expect(head3.keyFingerprint).not.toBe(head1.keyFingerprint);

  // All three historical citations match the verified v3 chain.
  expect(
    userDeviceChainMatchesReference({
      progress: v3.progress,
      reference: head1,
    }),
  ).toBe(true);
  expect(
    userDeviceChainMatchesReference({
      progress: v3.progress,
      reference: head2,
    }),
  ).toBe(true);
  expect(
    userDeviceChainMatchesReference({
      progress: v3.progress,
      reference: head3,
    }),
  ).toBe(true);

  // Mixing v1's state hash with epoch 2 (or v3's state hash with epoch 1) fails.
  expect(
    userDeviceChainMatchesReference({
      progress: v3.progress,
      reference: {
        ...head1,
        userKeyEpoch: 2,
        keyFingerprint: head3.keyFingerprint,
      },
    }),
  ).toBe(false);
  expect(
    userDeviceChainMatchesReference({
      progress: v3.progress,
      reference: {
        ...head3,
        userKeyEpoch: 1,
        keyFingerprint: head1.keyFingerprint,
      },
    }),
  ).toBe(false);
  expect(
    userDeviceChainMatchesReference({
      progress: v3.progress,
      reference: { ...head3, keyFingerprint: head1.keyFingerprint },
    }),
  ).toBe(false);

  // resolveContainerUserRecipientKey parses and derives the canonical epoch id.
  const recipientKey = resolveContainerUserRecipientKey(v3.progress, head3);
  expect(recipientKey).not.toBeNull();
  expect(recipientKey?.recipientKeyEpochId).toBe(
    deriveUserRecipientKeyEpochId(head3),
  );
  expect(
    parseUserRecipientKeyEpochId(recipientKey?.recipientKeyEpochId ?? ""),
  ).toEqual({
    userId,
    userKeyEpoch: 2,
    userDeviceStateHash: head3.userDeviceStateHash,
  });

  // Progress rules reject rollback and same-epoch equivocation.
  expect(() =>
    assertContainerUserDeviceReferencesProgress([head1], [head2]),
  ).not.toThrow();
  expect(() =>
    assertContainerUserDeviceReferencesProgress([head2], [head3]),
  ).not.toThrow();
  expect(() =>
    assertContainerUserDeviceReferencesProgress([head3], [head2]),
  ).toThrow("regresses below");
  expect(() =>
    assertContainerUserDeviceReferencesProgress(
      [head1],
      [{ ...head2, keyFingerprint: head3.keyFingerprint }],
    ),
  ).toThrow("conflicts at the same key epoch");
});
