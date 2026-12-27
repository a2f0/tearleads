import type {
  RootIdentity,
  RootIdentityOrganization,
  RootIdentitySession,
} from "@tearleads/client-sdk";
import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import {
  MiniAppClipboardButton,
  MiniAppInfoHeading,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppColumnSetCells,
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
  MiniAppTable,
  MiniAppTableActionButton,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
  useMiniAppColumnSet,
} from "../../../components/mini-app/MiniAppTable";
import { rosterSeatAndSyncCells } from "../organizations/rosterSeatAndSyncCells";
import {
  ROOT_MEMBERSHIP_COLUMNS,
  ROOT_SESSION_COLUMNS,
} from "../tables/rootTableColumns";
import { ROOT_TABLE_FRAME_CLASS_NAME } from "../tables/rootTableFrame";
import { IdentityDeviceChain } from "./IdentityDeviceChain";
import { IdentitySuspension } from "./IdentitySuspension";
import { compactRootIdentifier, formatRootTimestamp } from "./rootDisplay";
import { useRootIdentityDetail } from "./useRootIdentityDetail";

function CopyableValue({ label, value }: { label: string; value: string }) {
  return (
    <span className="root-console-detail-value">
      <span className="root-console-detail-text" title={value}>
        {compactRootIdentifier(value)}
      </span>
      <MiniAppClipboardButton label={`Copy ${label}`} value={value} />
    </span>
  );
}

function IdentitySummary({ identity }: { identity: RootIdentity }) {
  return (
    <MiniAppKeyValueList aria-label="Identity">
      <MiniAppKeyValueRow label="User ID">
        <CopyableValue label="user ID" value={identity.userId} />
      </MiniAppKeyValueRow>
      <MiniAppKeyValueRow label="Signing Key">
        <CopyableValue
          label="signing key fingerprint"
          value={identity.signingKeyFingerprint}
        />
      </MiniAppKeyValueRow>
      <MiniAppKeyValueRow label="Default Organization">
        <CopyableValue
          label="default organization ID"
          value={identity.defaultOrganizationId}
        />
      </MiniAppKeyValueRow>
      <MiniAppKeyValueRow label="Registered">
        {formatRootTimestamp(identity.createdAt)}
      </MiniAppKeyValueRow>
      <MiniAppKeyValueRow label="Last Active">
        {formatRootTimestamp(identity.lastActiveAt)}
      </MiniAppKeyValueRow>
      <MiniAppKeyValueRow label="Registration IP">
        {identity.registrationSourceIpAddress ?? "Unknown"}
      </MiniAppKeyValueRow>
      <MiniAppKeyValueRow label="Root">
        {identity.isRoot ? "Yes" : "No"}
      </MiniAppKeyValueRow>
      <MiniAppKeyValueRow label="Suspended">
        {identity.suspendedAt
          ? formatRootTimestamp(identity.suspendedAt)
          : "No"}
      </MiniAppKeyValueRow>
      {identity.deletedAt && (
        <MiniAppKeyValueRow label="Deleted">
          {formatRootTimestamp(identity.deletedAt)}
        </MiniAppKeyValueRow>
      )}
    </MiniAppKeyValueList>
  );
}

function SessionsTable({
  sessions,
}: {
  sessions: ReadonlyArray<RootIdentitySession>;
}) {
  const { columns, visibleColumnIds } =
    useMiniAppColumnSet(ROOT_SESSION_COLUMNS);
  return (
    <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME.inset}>
      <MiniAppTable aria-label="Live sessions" columns={columns}>
        {sessions.length === 0 ? (
          <MiniAppTableEmptyRow colSpan={columns.length}>
            No live sessions.
          </MiniAppTableEmptyRow>
        ) : (
          sessions.map((session) => (
            <MiniAppTableRow key={session.id}>
              <MiniAppColumnSetCells
                cells={{
                  "last-active": (
                    <MiniAppTableText truncate={false}>
                      {formatRootTimestamp(session.lastActiveAt)}
                    </MiniAppTableText>
                  ),
                  "last-ip": (
                    <MiniAppTableText>
                      {session.lastActiveIp ?? "None"}
                    </MiniAppTableText>
                  ),
                  ips: (
                    <MiniAppTableText title={session.ipAddresses.join(", ")}>
                      {session.ipAddresses.length === 0
                        ? "None"
                        : session.ipAddresses.join(", ")}
                    </MiniAppTableText>
                  ),
                  created: (
                    <MiniAppTableText truncate={false}>
                      {formatRootTimestamp(session.createdAt)}
                    </MiniAppTableText>
                  ),
                  "signing-key": (
                    <MiniAppTableText title={session.signingKeyFingerprint}>
                      {compactRootIdentifier(session.signingKeyFingerprint)}
                    </MiniAppTableText>
                  ),
                }}
                columnIds={visibleColumnIds}
              />
            </MiniAppTableRow>
          ))
        )}
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}

function OrganizationsTable({
  organizations,
  onSelectOrganization,
}: {
  organizations: ReadonlyArray<RootIdentityOrganization>;
  onSelectOrganization: (organizationId: string) => void;
}) {
  const { columns, visibleColumnIds } = useMiniAppColumnSet(
    ROOT_MEMBERSHIP_COLUMNS,
  );
  return (
    <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME.inset}>
      <MiniAppTable aria-label="Organizations" columns={columns}>
        {organizations.length === 0 ? (
          <MiniAppTableEmptyRow colSpan={columns.length}>
            No organization memberships.
          </MiniAppTableEmptyRow>
        ) : (
          organizations.map((organization) => (
            <MiniAppTableRow
              key={organization.organizationId}
              interactive
              onActivate={() =>
                onSelectOrganization(organization.organizationId)
              }
            >
              <MiniAppColumnSetCells
                cells={{
                  name: (
                    <MiniAppTableActionButton
                      onClick={() =>
                        onSelectOrganization(organization.organizationId)
                      }
                      title={organization.organizationId}
                    >
                      {organization.organizationId}
                      {organization.isDefaultOrganization ? " (default)" : ""}
                    </MiniAppTableActionButton>
                  ),
                  roster: (
                    <MiniAppTableText>
                      {organization.roster.status}
                    </MiniAppTableText>
                  ),
                  ...rosterSeatAndSyncCells(organization.roster),
                  billing: (
                    <MiniAppTableText>
                      {organization.billing?.status ?? "none"}
                    </MiniAppTableText>
                  ),
                  "trial-ends": (
                    <MiniAppTableText truncate={false}>
                      {formatRootTimestamp(organization.billing?.trialEndsAt)}
                    </MiniAppTableText>
                  ),
                  "period-ends": (
                    <MiniAppTableText truncate={false}>
                      {formatRootTimestamp(
                        organization.billing?.currentPeriodEndsAt,
                      )}
                    </MiniAppTableText>
                  ),
                  seats: (
                    <MiniAppTableText>
                      {organization.billing?.seatCount ?? 0}
                    </MiniAppTableText>
                  ),
                }}
                columnIds={visibleColumnIds}
              />
            </MiniAppTableRow>
          ))
        )}
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}

export function IdentityDetailView({
  userId,
  onSelectOrganization,
}: {
  userId: string;
  onSelectOrganization: (organizationId: string) => void;
}) {
  const { detail, error, loading, organizations, refresh } =
    useRootIdentityDetail(userId);
  useWindowRefreshMenuItem({
    disabled: loading,
    onRefresh: refresh,
    refreshing: loading,
  });

  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Identity</h2>
      </MiniAppSectionHeading>
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      {detail ? (
        <>
          <IdentitySummary identity={detail.identity} />
          <IdentitySuspension identity={detail.identity} onChanged={refresh} />
          <IdentityDeviceChain deviceChain={detail.deviceChain} />
          <MiniAppInfoHeading>Live Sessions</MiniAppInfoHeading>
          <SessionsTable sessions={detail.sessions} />
        </>
      ) : (
        !error && <MiniAppStatus>Loading identity...</MiniAppStatus>
      )}
      {organizations && (
        <>
          <MiniAppInfoHeading>Organizations</MiniAppInfoHeading>
          <OrganizationsTable
            organizations={organizations}
            onSelectOrganization={onSelectOrganization}
          />
        </>
      )}
    </MiniAppSection>
  );
}
