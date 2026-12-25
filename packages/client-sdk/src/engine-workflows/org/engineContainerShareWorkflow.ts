import type { ContainerContentsStoreRuntime } from "../../client";
import type { EngineClient } from "../../engine";
import {
  installMissingSyncCredentials,
  resolveCanonicalApiOrigin,
} from "../engineLiveSyncCredentials";
import {
  isPlainRecord,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { runEngineRemoteContainerMutation } from "./engineContainerRemoteWorkflow";
import {
  resolveShareAuthorContext,
  throwUnlessVouchedFor,
} from "./engineContainerShareHelpers";
import { runEngineGroupChange } from "./engineOrgGroupCommit";
import { settleSavedGroupChange } from "./engineOrgMutationEnv";
import { policyJournalScopeOf } from "./engineOrgSigner";
import { collectEnginePolicySigners } from "./enginePolicyResolution";

export interface ShareContainerInput {
  readonly accessLevel: "admin" | "read" | "write";
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly containerId: string;
  readonly organizationId: string;
  readonly runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">;
}

/**
 * Gives a person access to a folder. The engine reads both as they are now, and shares it only
 * if the organization vouches for the person.
 */
export async function runEngineShareContainerWithUser(
  input: ShareContainerInput & { readonly userId: string },
): Promise<boolean> {
  const { accessLevel, client, containerId, userId } = input;
  const ctx = await resolveShareAuthorContext(input);
  if (!ctx) return false;
  const { author } = ctx.credentials;
  const organizationId =
    input.runtime.auth.organizationId ?? author.organizationId;
  await installMissingSyncCredentials(client, {
    ...ctx.credentials,
    author: { ...author, organizationId },
  });
  const answer = await runEngineRemoteContainerMutation(client, {
    author,
    containerId,
    operation: "share",
    recipient: { accessLevel, kind: "user", userId },
  });
  throwUnlessVouchedFor(answer, userId);
  const isShared =
    readRecordField(answer, "outcome") === "already_so" ||
    isPlainRecord(readRecordField(answer, "ack"));
  if (!isShared) throw new Error("The engine did not say that it shared");
  return true;
}

/**
 * Gives a group access to a folder. The engine reads both as they are now, and shares it only
 * if the group's signed name is `expectedGroupName`, by which the user chose the group.
 */
export async function runEngineShareContainerWithGroup(
  input: ShareContainerInput & {
    readonly expectedGroupName: string;
    readonly groupId: string;
  },
): Promise<boolean> {
  const { client, organizationId } = input;
  const ctx = await resolveShareAuthorContext(input);
  const identityTrustDomain = resolveCanonicalApiOrigin(input.apiBaseUrl ?? "");
  if (!ctx || !identityTrustDomain) return false;
  const { callerUserId: userId, signer } = ctx;
  const { author } = ctx.credentials;
  await installMissingSyncCredentials(client, {
    ...ctx.credentials,
    author: {
      ...author,
      organizationId: input.runtime.auth.organizationId ?? organizationId,
    },
  });
  const scope = policyJournalScopeOf(signer, {
    identityTrustDomain,
    organizationId,
    userId,
  });
  const readOrganizationAgain = () =>
    runEngineRemoteOrgWorkflow(client, {
      operation: "syncReadModel",
      organizationId,
      requesterUserId: userId,
    }).catch(() => undefined);
  const settled = await settleSavedGroupChange(
    client,
    { scope, signingPublicKeyBase64: signer.publicKeyBase64 },
    () =>
      collectEnginePolicySigners({
        callerDeviceSigner: ctx.callerDeviceSigner,
        callerRootSigner: {
          signingKeyFingerprint: ctx.rootSigningKeyFingerprint,
          signingPublicKeyBase64: ctx.rootSigningPublicKeyBase64,
          userId,
        },
        client,
      }),
  );
  // The user sees what became of it, even if this share is refused.
  if (settled) await readOrganizationAgain();
  const shared = await runEngineGroupChange(
    client,
    {
      accessLevel: input.accessLevel,
      author,
      chosenGroupName: input.expectedGroupName,
      containerId: input.containerId,
      groupId: input.groupId,
      operation: "setGrant",
      scope,
    },
    "The folder could not be shared with the group",
  );
  if (shared && !shared.readModelApplied) await readOrganizationAgain();
  return true;
}
