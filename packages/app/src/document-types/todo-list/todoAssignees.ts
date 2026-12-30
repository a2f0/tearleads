import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";
import { formatCompactDisplayId } from "@tearleads/client-sdk/engine-workflows";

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

function personLabel(
  userId: string,
  currentUserId: string | null,
  displayNames: ReadonlyMap<string, string>,
): string {
  const name = displayNames.get(userId)?.trim() ?? "";
  const isSelfPlaceholder = name.toLowerCase() === SELF_LABEL.toLowerCase();
  if (userId === currentUserId) {
    // A self profile with no name of its own is already titled "You".
    return name.length > 0 && !isSelfPlaceholder ? `${name} (you)` : SELF_LABEL;
  }
  return name.length > 0 && !isSelfPlaceholder
    ? name
    : formatCompactDisplayId(userId);
}

/**
 * The people an item may be assigned to, derived from the organization
 * roster: its active entries, with display names from the roster profiles
 * this device holds (readable by all organization members via the Roster
 * Profiles independent root, falling back to compact ids before sync). A
 * disabled entry is not offered, and an assignee who has left the roster keeps
 * their label, marked as such, so the item still says who it was for. Before
 * the roster loads, or for a session without an organization, the only option
 * is the viewer.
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
