import { KeyingVerificationError } from "@tearleads/crypto";
import {
  assertHeldContainerBinding,
  type HeldContainerBinding,
} from "../../../../data/persistence/container-contents/containerBinding";
import type { RemoteContainer, RemoteContainerHydrationState } from "../types";
import type { DestinationRole } from "./destinationRoleCache";

export interface BindingInput {
  readonly stillCurrent?: (() => boolean) | undefined;
  readonly heldBinding: HeldContainerBinding | null;
  readonly listed: Pick<RemoteContainer, "id" | "organizationId">;
  readonly role: DestinationRole;
  readonly runtime: RemoteContainerHydrationState["runtime"];
}

/**
 * A folder a foreign user created stays bound to the organization and metadata
 * document it was first verified under; post-purge re-shared folders arrive as
 * fresh shares under newly derived ids instead of rebinding held copies.
 */
export async function assertPermittedDestinationBinding(
  input: BindingInput,
): Promise<void> {
  const { heldBinding: held, listed, role, runtime } = input;
  if (role.createSignerUserId === runtime.auth.userId) return;
  if (held?.metadataDocumentId === null)
    throw new KeyingVerificationError(
      "signer_mismatch",
      "a local folder can bind only to its own signed create",
    );
  assertHeldContainerBinding(held, {
    organizationId: listed.organizationId,
    metadataDocumentIds: [role.metadataDocumentId],
  });
}
