import { OrganizationReadModelEncodedCursorSchema } from "@tearleads/validators/organizationReadModelCursor";
import { MAX_ORGANIZATION_MEMBERSHIPS_REVISION_LENGTH } from "@tearleads/validators/realtime";

/** Match production's single resync frame per socket and changed dependency. */
export function evictMswContainerInterests<Client>(input: {
  ancestorId: string;
  interests: Map<Client, Set<string>>;
  containerPath: ((id: string) => readonly string[] | null) | undefined;
  send: (client: Client, event: Record<string, unknown>) => void;
}): void {
  for (const [client, interest] of input.interests) {
    const containerIds = [...interest].filter((id) => {
      const path = input.containerPath?.(id) ?? [id];
      return id === input.ancestorId || path.includes(input.ancestorId);
    });
    for (const id of containerIds) interest.delete(id);
    if (containerIds.length)
      input.send(client, { containerIds, type: "resync_required" });
  }
}

/**
 * The revision production's hub would put on the acknowledgement of this
 * declaration: only a full, acknowledged `known_containers` that names the
 * revision its client holds asks, and the answer is the API's own read of the
 * socket user's list. False when the declaration does not ask; null when the
 * read yields nothing, as a failed read does in production.
 */
export function readMswDeclaredMembershipsRevision(
  message: Record<string, unknown>,
  identity: Promise<{ readonly userId: string } | null>,
  read: ((userId: string) => Promise<string>) | undefined,
): Promise<string | null> | false {
  const declared = Reflect.get(message, "organizationMembershipsRevision");
  if (
    !read ||
    Reflect.get(message, "type") !== "known_containers" ||
    typeof Reflect.get(message, "declarationId") !== "string" ||
    typeof declared !== "string" ||
    declared.length === 0 ||
    declared.length > MAX_ORGANIZATION_MEMBERSHIPS_REVISION_LENGTH
  ) {
    return false;
  }
  return identity
    .then((socketUser) => (socketUser ? read(socketUser.userId) : null))
    .catch(() => null);
}

/**
 * The cursor production's hub would put on the acknowledgement of an
 * authorized `known_organizations` declaration that named the cursor its
 * client holds. False when the declaration does not ask; null when the read
 * yields nothing, as a failed or empty read does in production.
 */
export function readMswDeclaredOrganizationReadModelCursor(
  message: Record<string, unknown>,
  organizationId: string | null,
  read: ((organizationId: string) => Promise<string | undefined>) | undefined,
): Promise<string | null> | false {
  const declared = Reflect.get(message, "readModelCursor");
  if (
    !read ||
    !organizationId ||
    Reflect.get(message, "type") !== "known_organizations" ||
    typeof Reflect.get(message, "declarationId") !== "string" ||
    !OrganizationReadModelEncodedCursorSchema.safeParse(declared).success
  ) {
    return false;
  }
  return read(organizationId)
    .then((cursor) => cursor ?? null)
    .catch(() => null);
}
