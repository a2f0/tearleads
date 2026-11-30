import type { RootOrganizationIdentity } from "@tearleads/client-sdk";
import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import { useCallback } from "react";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppButton,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppColumnSetCells,
  MiniAppTable,
  MiniAppTableActionButton,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
  useMiniAppColumnSet,
} from "../../../components/mini-app/MiniAppTable";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import {
  compactRootIdentifier,
  formatRootTimestamp,
} from "../identities/rootDisplay";
import {
  ROOT_ROSTER_COLUMNS,
  type RootRosterColumnId,
} from "../tables/rootTableColumns";
import { ROOT_TABLE_FRAME_CLASS_NAME } from "../tables/rootTableFrame";
import { rosterSeatAndSyncCells } from "./rosterSeatAndSyncCells";
import { useRootPage } from "./useRootPage";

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
            <MiniAppTableActionButton
              {...keyboardProps}
              aria-label={`Open identity ${identity.signingKeyFingerprint}`}
              onClick={() => onSelectIdentity(identity.userId)}
              title={identity.signingKeyFingerprint}
            >
              {compactRootIdentifier(identity.signingKeyFingerprint)}
            </MiniAppTableActionButton>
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
          joined: (
            <MiniAppTableText truncate={false}>
              {formatRootTimestamp(roster.joinedAt)}
            </MiniAppTableText>
          ),
          disabled: (
            <MiniAppTableText truncate={false}>
              {formatRootTimestamp(roster.disabledAt)}
            </MiniAppTableText>
          ),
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
  const tearleads = useTearleads();
  const request = useCallback(
    async (cursor: string | null) => {
      const result = await tearleads.root.listOrganizationIdentities(
        organizationId,
        cursor === null ? {} : { cursor },
      );
      return result.ok
        ? {
            ok: true as const,
            data: {
              items: result.data.identities,
              nextCursor: result.data.nextCursor,
            },
          }
        : result;
    },
    [organizationId, tearleads],
  );
  const { items, error, loading, nextCursor, loadMore, refresh } =
    useRootPage(request);
  const keyboard = useKeyboardListNavigation({
    getItemKey: ({ identity }) => identity.userId,
    items,
    primary: true,
  });
  const { columns, visibleColumnIds } =
    useMiniAppColumnSet(ROOT_ROSTER_COLUMNS);
  // Above the organization detail's Refresh while this tab is open, so the
  // toolbar Refresh reloads the roster.
  useWindowRefreshMenuItem({
    disabled: loading,
    onRefresh: refresh,
    priority: 100,
    refreshing: loading,
  });
  return (
    <>
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME.inset}>
        <MiniAppTable
          {...keyboard.containerProps}
          aria-label="Organization identities"
          columns={columns}
          ref={keyboard.setContainerNode}
        >
          {items.length === 0 ? (
            <MiniAppTableEmptyRow colSpan={columns.length}>
              {loading ? "Loading identities..." : "No roster identities."}
            </MiniAppTableEmptyRow>
          ) : (
            items.map((member, index) => (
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
            ))
          )}
        </MiniAppTable>
      </MiniAppTableFrame>
      {nextCursor !== null && (
        <MiniAppToolbar>
          <MiniAppButton disabled={loading} onClick={loadMore}>
            Load more identities
          </MiniAppButton>
        </MiniAppToolbar>
      )}
    </>
  );
}
