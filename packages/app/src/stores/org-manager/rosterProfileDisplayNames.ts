import type {
  OrganizationDirectory,
  OrganizationDirectoryUser,
} from "@tearleads/client-sdk";

export function getRosterProfileDocumentBindingKey(
  user: Pick<OrganizationDirectoryUser, "profileDocumentId" | "userId">,
): string | null {
  return user.profileDocumentId
    ? `${user.userId}\0${user.profileDocumentId}`
    : null;
}

export interface RosterProfileBindings {
  readonly bindingKey: string;
  readonly bindingsByUserId: ReadonlyMap<string, string>;
}

const EMPTY_ROSTER_PROFILE_BINDINGS: ReadonlyMap<string, string> = new Map();

export function getRosterProfileBindings(
  directory: OrganizationDirectory | null,
  organizationId: string | null,
): RosterProfileBindings {
  if (!directory || directory.organizationId !== organizationId) {
    return {
      bindingKey: "purged",
      bindingsByUserId: EMPTY_ROSTER_PROFILE_BINDINGS,
    };
  }
  const bindingsByUserId = new Map<string, string>();
  for (const user of directory.users) {
    const key = getRosterProfileDocumentBindingKey(user);
    if (key !== null) {
      bindingsByUserId.set(user.userId, key);
    }
  }
  return {
    bindingKey: JSON.stringify(Array.from(bindingsByUserId.values()).sort()),
    bindingsByUserId,
  };
}

// Keep names for members whose profile binding did not change while a reload
// for another member's new/updated binding is in flight; immediately drop any
// member whose binding changed or disappeared (fail-closed per user).
export function retainMatchingRosterProfileDisplayNames(input: {
  readonly currentBindingKey: string;
  readonly currentBindingsByUserId: ReadonlyMap<string, string>;
  readonly empty: ReadonlyMap<string, string>;
  readonly previousBindingKey: string;
  readonly previousBindingsByUserId: ReadonlyMap<string, string>;
  readonly previousNames: ReadonlyMap<string, string>;
}): ReadonlyMap<string, string> {
  if (input.previousBindingKey === input.currentBindingKey) {
    return input.previousNames;
  }
  const retained = new Map<string, string>();
  for (const [uid, name] of input.previousNames.entries()) {
    const binding = input.currentBindingsByUserId.get(uid);
    if (
      binding !== undefined &&
      input.previousBindingsByUserId.get(uid) === binding
    ) {
      retained.set(uid, name);
    }
  }
  return retained.size > 0 ? retained : input.empty;
}
