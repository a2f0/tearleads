import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";

type OrganizationDirectory = OrganizationDirectoryAndGroups["directory"];

export interface TodoAssigneeOption {
  readonly label: string;
  readonly userId: string;
}

export interface TodoAssigneeRoster {
  /** Whether the organization roster has loaded; before that only "you". */
  readonly loaded: boolean;
  /** Assignable people: the roster's active entries, you first. */
  readonly options: ReadonlyArray<TodoAssigneeOption>;
  /** A label for any stored assignee, including one no longer on the roster. */
  readonly labelFor: (userId: string) => string;
}

const SELF_LABEL = "You";

function shortUserId(userId: string): string {
  return userId.length > 12 ? `${userId.slice(0, 8)}…` : userId;
}

function personLabel(
  userId: string,
  currentUserId: string | null,
  displayNames: ReadonlyMap<string, string>,
): string {
  const name = displayNames.get(userId)?.trim() ?? "";
  if (userId === currentUserId) {
    // A self profile with no name of its own is already titled "You".
    return name.length > 0 && name !== SELF_LABEL
      ? `${name} (you)`
      : SELF_LABEL;
  }
  return name.length > 0 ? name : shortUserId(userId);
}

/**
 * The people an item may be assigned to, derived from the organization
 * roster: its active entries, with display names from the roster profiles
 * this device holds (names are encrypted profile documents, so a member
 * without them sees short ids). A disabled entry is not offered, and an
 * assignee who has left the roster keeps their label, marked as such, so the
 * item still says who it was for. Before the roster loads, or for a session
 * without an organization, the only option is the viewer.
 */
export function deriveTodoAssigneeRoster(input: {
  readonly currentUserId: string | null;
  readonly directory: OrganizationDirectory | null;
  readonly displayNames: ReadonlyMap<string, string>;
}): TodoAssigneeRoster {
  const { currentUserId, directory, displayNames } = input;
  const activeIds = new Set(
    (directory?.users ?? [])
      .filter((user) => user.status === "active")
      .map((user) => user.userId),
  );
  if (currentUserId) activeIds.add(currentUserId);

  const options = [...activeIds]
    .map((userId) => ({
      label: personLabel(userId, currentUserId, displayNames),
      userId,
    }))
    .sort((left, right) => {
      if (left.userId === currentUserId) return -1;
      if (right.userId === currentUserId) return 1;
      return (
        left.label.localeCompare(right.label, "en", { sensitivity: "base" }) ||
        (left.userId < right.userId ? -1 : 1)
      );
    });

  return {
    labelFor: (userId) => {
      const label = personLabel(userId, currentUserId, displayNames);
      return directory !== null && !activeIds.has(userId)
        ? `${label} (not on roster)`
        : label;
    },
    loaded: directory !== null,
    options,
  };
}
