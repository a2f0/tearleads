import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import { useEffect, useState } from "react";

/** The dialog stays open while its deletion runs, which cannot be cancelled. */
interface GroupDeletion {
  readonly groupId: string;
  readonly status: "confirming" | "deleting";
}

export function useGroupDeletionConfirmation({
  canDeleteGroup,
  deleteGroup,
  groups,
  mutating,
}: {
  canDeleteGroup: (group: OrganizationGroupSummary) => boolean;
  deleteGroup: (groupId: string) => Promise<void>;
  groups: ReadonlyArray<OrganizationGroupSummary>;
  mutating: boolean;
}) {
  const [deletion, setDeletion] = useState<GroupDeletion | null>(null);
  const group =
    groups.find((candidate) => candidate.groupId === deletion?.groupId) ?? null;
  const deleting = group !== null && deletion?.status === "deleting";
  const disabled = deleting || mutating || !group || !canDeleteGroup(group);
  useEffect(() => {
    if (deletion && !group) {
      setDeletion(null);
    }
  }, [deletion, group]);

  const request = (targetId: string) => {
    const target = groups.find((candidate) => candidate.groupId === targetId);
    if (target && !deleting && !mutating && canDeleteGroup(target)) {
      setDeletion({ groupId: targetId, status: "confirming" });
    }
  };

  const confirm = () => {
    if (disabled || !group) {
      return;
    }
    const running: GroupDeletion = {
      groupId: group.groupId,
      status: "deleting",
    };
    setDeletion(running);
    void deleteGroup(group.groupId).finally(() => {
      setDeletion((current) => (current === running ? null : current));
    });
  };

  return {
    cancel: () => {
      if (!deleting) {
        setDeletion(null);
      }
    },
    confirm,
    deleting,
    disabled,
    group,
    request,
  };
}
