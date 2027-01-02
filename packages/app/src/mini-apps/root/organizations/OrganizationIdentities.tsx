import type { RootOrganizationIdentity } from "@tearleads/client-sdk";
import { useCallback } from "react";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppColumnSetCells,
  MiniAppTableRow,
  MiniAppTableText,
  useMiniAppColumnSet,
} from "../../../components/mini-app/MiniAppTable";
import { useRootAdminClient } from "../../../providers/engine/useRootAdminClient";
import { compactRootIdentifier } from "../identities/rootDisplay";
import {
  RootIdentityLink,
  RootLoadMore,
  RootTable,
  RootTimestamp,
} from "../tables/RootTable";
import {
  ROOT_ROSTER_COLUMNS,
  type RootRosterColumnId,
} from "../tables/rootTableColumns";
import { useRootRefresh } from "../tables/useRootRefresh";
import { rosterSeatAndSyncCells } from "./rosterSeatAndSyncCells";
import { type RootPageQuery, toRootPage, useRootPage } from "./useRootPage";

function RosterRow({
  columnIds,
  keyboardProps,
  member: { identity, roster },
  onSelectIdentity,
  organizationId,
}: {
  columnIds: ReadonlyArray<RootRosterColumnId>;
  keyboardProps: KeyboardRovingItemProps;
  member: RootOrganizationIdentity;
  onSelectIdentity: (userId: string) => void;
  organizationId: string;
}) {
  return (
    <MiniAppTableRow
      interactive
      onActivate={() => onSelectIdentity(identity.userId)}
    >
      <MiniAppColumnSetCells
        cells={{
          key: (
            <RootIdentityLink
              identity={identity}
              keyboardProps={keyboardProps}
              onSelect={onSelectIdentity}
            />
          ),
          user: (
            <MiniAppTableText title={identity.userId}>
              {compactRootIdentifier(identity.userId)}
              {identity.defaultOrganizationId === organizationId
                ? " (default)"
                : ""}
            </MiniAppTableText>
          ),
          status: <MiniAppTableText>{roster.status}</MiniAppTableText>,
          ...rosterSeatAndSyncCells(roster),
          joined: <RootTimestamp value={roster.joinedAt} />,
          disabled: <RootTimestamp value={roster.disabledAt} />,
        }}
        columnIds={columnIds}
      />
    </MiniAppTableRow>
  );
}

export function OrganizationIdentities({
  organizationId,
  onSelectIdentity,
}: {
  organizationId: string;
  onSelectIdentity: (userId: string) => void;
}) {
  const root = useRootAdminClient();
  const request = useCallback(
    async (query: RootPageQuery) =>
      toRootPage(
        await root.listOrganizationIdentities(organizationId, query),
        ({ identities }) => ({ items: identities }),
      ),
    [organizationId, root],
  );
  const page = useRootPage(request);
  const { items, error, loading, refresh } = page;
  const keyboard = useKeyboardListNavigation({
    getItemKey: ({ identity }) => identity.userId,
    items,
    primary: true,
  });
  const { columns, visibleColumnIds } =
    useMiniAppColumnSet(ROOT_ROSTER_COLUMNS);
  // Above the organization detail's Refresh while this tab is open, so the
  // toolbar Refresh reloads the roster.
  useRootRefresh({ loading, priority: 100, refresh });
  return (
    <>
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      <RootTable
        columns={columns}
        empty={loading ? "Loading identities..." : "No roster identities."}
        frame="inset"
        keyboard={keyboard}
        label="Organization identities"
      >
        {items.map((member, index) => (
          <RosterRow
            columnIds={visibleColumnIds}
            key={member.identity.userId}
            keyboardProps={keyboard.getItemProps({
              index,
              key: member.identity.userId,
              onActivate: () => onSelectIdentity(member.identity.userId),
            })}
            member={member}
            onSelectIdentity={onSelectIdentity}
            organizationId={organizationId}
          />
        ))}
      </RootTable>
      <RootLoadMore label="Load more identities" page={page} />
    </>
  );
}
