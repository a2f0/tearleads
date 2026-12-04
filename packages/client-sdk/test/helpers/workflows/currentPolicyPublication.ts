import { serializeKeyingCanonicalJson } from "@tearleads/crypto";
import { KeyingCheckpointRepository } from "../../../src/data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { parseOrganizationAuthorityDescriptor } from "../../../src/data/principalContracts/organizationAuthorityDescriptor";
import {
  buildOrganizationGroupDirectoryPolicyRequest,
  replaceOrganizationGroupHead,
} from "../../../src/data/principals/organizationGroupDirectoryRequest";
import { captureAcknowledgedPrincipalPredecessor } from "../../../src/workflows/principals/acknowledgements/acknowledgedPrincipalPredecessor";
import type { RecoverPrincipalPolicyHistoryOptions } from "../../../src/workflows/principals/historyRecovery/principalHistoryRecoveryTypes";
import { recoverScopedPrincipalPolicyHistory } from "../../../src/workflows/principals/historyRecovery/recoverScopedPrincipalPolicyHistory";
import type { signedAuthorityRecoveryHistory } from "../data/principalAuthorityRecovery";
import {
  policyBundleAfterMutation,
  policyReceiptFromBundle,
  principalPolicyHead,
} from "../data/principalPolicyFixtures";
import { createSyntheticUserEncryptionKeyTarget } from "../data/userEncryptionKeyFixtures";
import { currentPolicyAcknowledgementFixture } from "./currentPolicyAcknowledgement";

export async function currentPolicyPublicationFixture(
  history: Awaited<ReturnType<typeof signedAuthorityRecoveryHistory>>,
) {
  const f = await currentPolicyAcknowledgementFixture(history, "group");
  try {
    const directory = await recoverScopedPrincipalPolicyHistory({
      ...f.options,
      reference: principalPolicyHead(history.directory),
    });
    await new KeyingCheckpointRepository(
      f.options.execSql,
    ).advanceKeyingCheckpointsAtomically({
      organizationId: history.organizationId,
      access: [],
      policies: [f.input.verifiedCurrentPolicy, directory.policy],
    });
    const identity = await history.resolveTrustedUserIdentity(
      history.signerUserId,
    );
    if (!identity) throw new Error("Missing fixture identity");
    const descriptor = parseOrganizationAuthorityDescriptor(
      history.directory.currentPayload.ciphertext,
    );
    const organizationRequest =
      await buildOrganizationGroupDirectoryPolicyRequest({
        currentUserSecretKey: null,
        adminProjection: history.admin.currentProjection,
        adminUserEncryptionKeys: [
          await createSyntheticUserEncryptionKeyTarget({
            publicKey: identity.encapsulationPublicKey,
            userId: identity.userId,
          }),
        ],
        adminUsers: [identity],
        // Without the signer's key the successor rotates, so the
        // publication also retires the predecessor's key.
        currentPolicy: history.directory,
        descriptor,
        groupHeads: replaceOrganizationGroupHead({
          descriptor,
          nextHead: f.input.expectedHead,
        }),
        signerUserId: history.signerUserId,
        signingFingerprint: identity.signingKeyFingerprint,
        signingKeyPair: history.signingKeyPair,
      });
    const organizationBundle = await policyBundleAfterMutation({
      previous: history.directory,
      mutation: organizationRequest,
    });
    const groupRecovery: RecoverPrincipalPolicyHistoryOptions = {
      ...f.options,
      expectedHead: principalPolicyHead(history.group),
      protection: {
        ...f.options.protection,
        context: serializeKeyingCanonicalJson([
          "tearleads.sdk.principal-history.scoped-group.v1",
          f.options.protection.context,
          history.organizationId,
          history.admin.currentState.principalId,
        ]),
      },
      loadExternalAuthority: async () => f.input.externalAuthority,
    };
    const organizationRecovery: RecoverPrincipalPolicyHistoryOptions = {
      ...f.options,
      expectedHead: principalPolicyHead(history.directory),
      protection: {
        ...f.options.protection,
        context: serializeKeyingCanonicalJson([
          "tearleads.sdk.principal-history.directory.v1",
          f.options.protection.context,
        ]),
      },
    };
    return {
      ...f,
      groupRecovery,
      organizationBundle,
      organizationRecovery,
      publication: {
        execSql: f.options.execSql,
        organizationId: history.organizationId,
        entries: [
          {
            recovery: groupRecovery,
            predecessor:
              await captureAcknowledgedPrincipalPredecessor(groupRecovery),
            request: f.input.request,
            response: policyReceiptFromBundle(f.response),
          },
          {
            recovery: organizationRecovery,
            predecessor:
              await captureAcknowledgedPrincipalPredecessor(
                organizationRecovery,
              ),
            request: organizationRequest,
            response: policyReceiptFromBundle(organizationBundle),
          },
        ],
        stillCurrent: () => f.lifetime.current,
      },
    };
  } catch (error) {
    f.close();
    throw error;
  }
}
