export const GROUP_LABELS = {
  // The group's name renders highlighted between the lead and the tail.
  deleteConfirmationMessageLead: "Delete",
  deleteConfirmationMessageTail: "? This cannot be undone.",
  loadingGroups: "Loading groups...",
  loadingMembers: "Loading group members...",
  unmadeChange: "A change of a group was not made",
  unmadeChangeDismiss: (message: string) => `Dismiss: ${message}`,
  unmadeChangeKept: "The notice could not be dismissed.",
  unmadeChangesHeading: "Changes that were not made",
} as const;
