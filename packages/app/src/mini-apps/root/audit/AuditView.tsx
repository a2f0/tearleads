import type { RootAuditEvent } from "@tearleads/client-sdk";
import { useCallback } from "react";
import {
  MiniAppInput,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppColumnSetCells,
  MiniAppTableActionButton,
  MiniAppTableRow,
  MiniAppTableText,
  useMiniAppColumnSet,
} from "../../../components/mini-app/MiniAppTable";
import { useRootAdminClient } from "../../../providers/engine/useRootAdminClient";
import { compactRootIdentifier } from "../identities/rootDisplay";
import {
  type RootPageQuery,
  toRootPage,
  useRootPage,
} from "../organizations/useRootPage";
import { RootLoadMore, RootTable, RootTimestamp } from "../tables/RootTable";
import {
  ROOT_AUDIT_COLUMNS,
  type RootAuditColumnId,
} from "../tables/rootTableColumns";
import { useRootRefresh } from "../tables/useRootRefresh";
import { rootAuditActionLabel } from "./auditLabels";
import { useAuditSubjectDraft } from "./useAuditSubjectDraft";
import { type OperatorNames, useOperatorNames } from "./useOperatorNames";

interface AuditLinks {
  onSelectIdentity: (userId: string) => void;
  onSelectOrganization: (organizationId: string) => void;
}

const NO_NAMES: ReadonlyMap<string, string> = new Map();

function OperatorNamesStatus({
  operatorNames,
}: {
  operatorNames: OperatorNames;
}) {
  switch (operatorNames.status) {
    case "otherOrganization":
      return (
        <MiniAppStatus>
          Operators are named from the operator organization's roster. Switch to
          it in Org Manager to see their names.
        </MiniAppStatus>
      );
    case "failed":
      return (
        <MiniAppStatus tone="error">
          Operator names could not be read on this device.
        </MiniAppStatus>
      );
    case "loading":
    case "named":
    case "unknown":
      return null;
  }
}

/**
 * A roster name beside the identifier it belongs to. People choose their own
 * profile names, so in an audit trail the identifier stays visible.
 */
function namedIdentifier(
  name: string | undefined,
  identifier: string,
  unnamed: string,
): string {
  return name === undefined
    ? unnamed
    : `${name} (${compactRootIdentifier(identifier)})`;
}

function AuditTarget({
  event,
  names,
  onSelectIdentity,
  onSelectOrganization,
}: AuditLinks & {
  event: RootAuditEvent;
  names: ReadonlyMap<string, string>;
}) {
  const { targetOrganizationId, targetUserId } = event;
  if (targetUserId !== null) {
    return (
      <MiniAppTableActionButton
        onClick={() => onSelectIdentity(targetUserId)}
        title={targetUserId}
      >
        {namedIdentifier(
          names.get(targetUserId),
          targetUserId,
          `Identity ${compactRootIdentifier(targetUserId)}`,
        )}
      </MiniAppTableActionButton>
    );
  }
  if (targetOrganizationId !== null) {
    return (
      <MiniAppTableActionButton
        onClick={() => onSelectOrganization(targetOrganizationId)}
        title={targetOrganizationId}
      >
        Organization {compactRootIdentifier(targetOrganizationId)}
      </MiniAppTableActionButton>
    );
  }
  return <MiniAppTableText muted>None</MiniAppTableText>;
}

function AuditRow({
  columnIds,
  event,
  names,
  ...links
}: AuditLinks & {
  columnIds: ReadonlyArray<RootAuditColumnId>;
  event: RootAuditEvent;
  names: ReadonlyMap<string, string>;
}) {
  const { actorSigningKeyFingerprint, actorUserId } = event;
  return (
    <MiniAppTableRow>
      <MiniAppColumnSetCells
        cells={{
          when: <RootTimestamp value={event.occurredAt} />,
          operator:
            actorUserId === null ? (
              <MiniAppTableText>API CLI</MiniAppTableText>
            ) : (
              <MiniAppTableActionButton
                onClick={() => links.onSelectIdentity(actorUserId)}
                title={actorSigningKeyFingerprint ?? actorUserId}
              >
                {namedIdentifier(
                  names.get(actorUserId),
                  actorSigningKeyFingerprint ?? actorUserId,
                  compactRootIdentifier(
                    actorSigningKeyFingerprint ?? actorUserId,
                  ),
                )}
              </MiniAppTableActionButton>
            ),
          action: (
            <MiniAppTableText title={event.action}>
              {rootAuditActionLabel(event.action)}
            </MiniAppTableText>
          ),
          target: <AuditTarget event={event} names={names} {...links} />,
          filter: (
            <MiniAppTableText
              muted={event.filter === null}
              title={event.filter ?? undefined}
            >
              {event.filter ?? "None"}
            </MiniAppTableText>
          ),
          ip: (
            <MiniAppTableText muted={event.sourceIpAddress === null}>
              {event.sourceIpAddress ?? "Unknown"}
            </MiniAppTableText>
          ),
        }}
        columnIds={columnIds}
      />
    </MiniAppTableRow>
  );
}

export function AuditView({
  subjectId,
  onSubjectChange,
  ...links
}: AuditLinks & {
  subjectId: string | null;
  onSubjectChange: (subjectId: string | null) => void;
}) {
  const root = useRootAdminClient();
  const { draft, draftIsIncomplete, updateDraft } = useAuditSubjectDraft(
    subjectId,
    onSubjectChange,
  );
  const request = useCallback(
    async (query: RootPageQuery) =>
      toRootPage(
        await root.listAuditEvents({
          ...(subjectId === null ? {} : { subjectId }),
          ...query,
        }),
        // The organization is kept across refreshes, so the roster's names
        // stay loaded.
        ({ events, operatorOrganizationId }) => ({
          context: operatorOrganizationId,
          items: events,
        }),
      ),
    [root, subjectId],
  );
  const page = useRootPage(request);
  const { context, items, error, loading, refresh } = page;
  const operatorNames = useOperatorNames(context ?? null);
  const names =
    operatorNames.status === "named" ? operatorNames.names : NO_NAMES;
  const { columns, visibleColumnIds } = useMiniAppColumnSet(ROOT_AUDIT_COLUMNS);
  useRootRefresh({ loading, refresh });
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Audit</h2>
      </MiniAppSectionHeading>
      <MiniAppStatus>
        Every root lookup and root access change, newest first. Viewing this
        trail is recorded too.
      </MiniAppStatus>
      <MiniAppToolbar wrap>
        <MiniAppInput
          aria-label="Filter by identity or organization ID"
          className="root-console-filter"
          onChange={(event) => updateDraft(event.target.value)}
          placeholder="Identity or organization ID"
          spellCheck={false}
          value={draft}
        />
      </MiniAppToolbar>
      {draftIsIncomplete && (
        <MiniAppStatus>Enter a full user or organization ID.</MiniAppStatus>
      )}
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      <OperatorNamesStatus operatorNames={operatorNames} />
      <RootTable
        columns={columns}
        empty={loading ? "Loading audit events..." : "No audit events."}
        frame="list"
        label="Audit events"
      >
        {items.map((event) => (
          <AuditRow
            columnIds={visibleColumnIds}
            event={event}
            key={event.id}
            names={names}
            {...links}
          />
        ))}
      </RootTable>
      <RootLoadMore page={page} />
    </MiniAppSection>
  );
}
