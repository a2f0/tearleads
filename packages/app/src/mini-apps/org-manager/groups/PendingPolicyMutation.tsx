import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import { useState } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  usePendingPolicyMutation,
  usePendingPolicyMutationAction,
} from "./usePendingPolicyMutation";

function ConfirmStopRetrying(props: {
  busy: boolean;
  onKeep: () => void;
  onStop: () => void;
}) {
  return (
    <>
      <p>
        Stopping retries will not undo a change that was already applied. Review
        current access before making another change.
      </p>
      <MiniAppActions>
        <MiniAppButton disabled={props.busy} onClick={props.onKeep}>
          Keep saved request
        </MiniAppButton>
        <MiniAppButton disabled={props.busy} onClick={props.onStop}>
          Stop retrying this change
        </MiniAppButton>
      </MiniAppActions>
    </>
  );
}

function PendingPolicyMutationActions(props: {
  busy: boolean;
  onRetry: () => void;
  onStopRetrying: () => void;
  unreadable: boolean;
}) {
  return (
    <MiniAppActions>
      {!props.unreadable && (
        <MiniAppButton disabled={props.busy} onClick={props.onRetry}>
          {props.busy ? "Resolving…" : "Retry saved change"}
        </MiniAppButton>
      )}
      <MiniAppButton disabled={props.busy} onClick={props.onStopRetrying}>
        Stop retrying…
      </MiniAppButton>
    </MiniAppActions>
  );
}

export function PendingPolicyMutation(props: {
  organizationId: string;
  groups: readonly OrganizationGroupSummary[];
  refreshSignal: string | null;
  mutating: boolean;
  onResolved: () => void | Promise<void>;
}) {
  const snapshot = usePendingPolicyMutation(props);
  const action = usePendingPolicyMutationAction({ ...props, snapshot });
  const [confirmedRequest, setConfirmedRequest] = useState<
    typeof snapshot.pending | typeof snapshot.unreadable
  >(null);
  const pending = snapshot.pending;
  const selected = pending ?? snapshot.unreadable;
  const confirming = selected !== null && confirmedRequest === selected;
  const group = props.groups.find(
    (group) => group.groupId === pending?.groupId,
  );
  // A change is saved before it is sent, so one that is under way is there as well.
  if (props.mutating) return null;
  if (!selected)
    return snapshot.error ? (
      <MiniAppStatus tone="error">{snapshot.error}</MiniAppStatus>
    ) : null;
  return (
    <section aria-label="Saved access change">
      <strong>Saved access change</strong>
      {snapshot.unreadable && (
        <p>
          This saved request cannot be read or retried. You can explicitly
          discard the local request to continue.
        </p>
      )}
      <p>
        An earlier change{" "}
        {group?.name ? `for ${group.name}` : "in this organization"} may already
        have been applied. Resolve it before making another access change.
      </p>
      {snapshot.error && (
        <MiniAppStatus tone="error">{snapshot.error}</MiniAppStatus>
      )}
      {confirming ? (
        <ConfirmStopRetrying
          busy={action.busy}
          onKeep={() => setConfirmedRequest(null)}
          onStop={() => {
            void action.run(true);
          }}
        />
      ) : (
        <PendingPolicyMutationActions
          busy={action.busy}
          onRetry={() => {
            void action.run(false);
          }}
          onStopRetrying={() => setConfirmedRequest(selected)}
          unreadable={Boolean(snapshot.unreadable)}
        />
      )}
    </section>
  );
}
