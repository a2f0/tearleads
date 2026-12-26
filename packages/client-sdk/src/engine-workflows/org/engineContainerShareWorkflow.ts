import type { ContainerContentsStoreRuntime } from "../../client";
import type { EngineClient } from "../../engine";
import { runWithOptionalEngineRootIdentity } from "../auth/engineOpenIdentity";
import {
  authorUsesOpenRootIdentity,
  installMissingSyncCredentials,
  resolveCanonicalApiOrigin,
} from "../engineLiveSyncCredentials";
import { isPlainRecord, readRecordField } from "../engineRemoteWorkflow";
import { runEngineRemoteContainerMutation } from "./engineContainerRemoteWorkflow";
import {
  resolveShareAuthorContext,
  throwUnlessVouchedFor,
} from "./engineContainerShareHelpers";
import {
  readOrganizationAgain,
  runEngineGroupChange,
} from "./engineOrgGroupCommit";
import { policyJournalScopeOf } from "./engineOrgSigner";

export interface ShareContainerInput {
  readonly accessLevel: "admin" | "read" | "write";
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly containerId: string;
  readonly isIdentityCurrent?: (() => boolean) | undefined;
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
  await installMissingSyncCredentials(
    client,
    {
      ...ctx.credentials,
      author: { ...author, organizationId },
    },
    ctx.openRoot,
  );
  const answer = await runWithOptionalEngineRootIdentity(
    client,
    ctx.openRoot.identity,
    authorUsesOpenRootIdentity(author),
    ctx.openRoot.isCurrent,
    (hooks) =>
      runEngineRemoteContainerMutation(
        client,
        {
          accessLevel,
          author,
          containerId,
          operation: "share",
          subjectId: userId,
        },
        hooks,
      ),
  );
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
  await installMissingSyncCredentials(
    client,
    {
      ...ctx.credentials,
      author: {
        ...author,
        organizationId: input.runtime.auth.organizationId ?? organizationId,
      },
    },
    ctx.openRoot,
  );
  const scope = policyJournalScopeOf(signer, {
    identityTrustDomain,
    organizationId,
    userId,
  });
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
    ctx.openRoot,
  );
  if (shared && !shared.readModelApplied) {
    await readOrganizationAgain(client, scope);
  }
  return true;
}
