import { useMemo } from "react";
import { useOrganizationRosterNames } from "../../stores/org-manager/useOrganizationRosterNames";
import {
  deriveTodoAssigneeRoster,
  type TodoAssigneeRoster,
} from "./todoAssignees";

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * The signed-in organization's roster as assignee options, named from the
 * roster profiles on this device (see `useOrganizationRosterNames`). Until
 * the roster loads, only the viewer is offered.
 */
export function useTodoAssigneeRoster(
  currentUserId: string | null,
): TodoAssigneeRoster {
  const roster = useOrganizationRosterNames({
    enabled: true,
    failureMessage: "Failed to load the to-do assignee roster",
  });
  const ready = roster.status === "ready" ? roster : null;
  return useMemo(
    () =>
      deriveTodoAssigneeRoster({
        currentUserId,
        directory: ready?.directory ?? null,
        displayNames: ready?.names ?? NO_NAMES,
      }),
    [currentUserId, ready],
  );
}
