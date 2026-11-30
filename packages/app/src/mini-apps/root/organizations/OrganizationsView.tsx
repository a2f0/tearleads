import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import { useCallback, useState } from "react";
import { useKeyboardListNavigation } from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppButton,
  MiniAppSection,
  MiniAppSectionHeading,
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
import { formatRootTimestamp } from "../identities/rootDisplay";
import { OrganizationSearchForm } from "../reports/OrganizationSearchForm";
import { ROOT_ORGANIZATION_COLUMNS } from "../tables/rootTableColumns";
import { ROOT_TABLE_FRAME_CLASS_NAME } from "../tables/rootTableFrame";
import { useRootPage } from "./useRootPage";

export function OrganizationsView({
  onSelectOrganization,
}: {
  onSelectOrganization: (organizationId: string) => void;
}) {
  const tearleads = useTearleads();
  const [search, setSearch] = useState("");
  const request = useCallback(
    async (cursor: string | null) => {
      const result = await tearleads.root.listOrganizations({
        search,
        ...(cursor === null ? {} : { cursor }),
      });
      return result.ok
        ? {
            ok: true as const,
            data: {
              items: result.data.organizations,
              nextCursor: result.data.nextCursor,
            },
          }
        : result;
    },
    [search, tearleads],
  );
  const { items, error, loading, nextCursor, loadMore, refresh } =
    useRootPage(request);
  const keyboard = useKeyboardListNavigation({
    getItemKey: (org) => org.organizationId,
    items,
    primary: true,
  });
  const { columns, visibleColumnIds } = useMiniAppColumnSet(
    ROOT_ORGANIZATION_COLUMNS,
  );
  useWindowRefreshMenuItem({
    disabled: loading,
    onRefresh: refresh,
    refreshing: loading,
  });
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Organizations</h2>
      </MiniAppSectionHeading>
      <OrganizationSearchForm
        search={search}
        loading={loading}
        onSearch={setSearch}
        onRefresh={refresh}
      />
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME.list}>
        <MiniAppTable
          {...keyboard.containerProps}
          aria-label="Organizations"
          columns={columns}
          ref={keyboard.setContainerNode}
        >
          {items.length === 0 ? (
            <MiniAppTableEmptyRow colSpan={columns.length}>
              {loading ? "Loading organizations..." : "No organizations found."}
            </MiniAppTableEmptyRow>
          ) : (
            items.map((org, index) => (
              <MiniAppTableRow
                key={org.organizationId}
                interactive
                onActivate={() => onSelectOrganization(org.organizationId)}
              >
                <MiniAppColumnSetCells
                  cells={{
                    id: (
                      <MiniAppTableActionButton
                        {...keyboard.getItemProps({
                          index,
                          key: org.organizationId,
                          onActivate: () =>
                            onSelectOrganization(org.organizationId),
                        })}
                        onClick={() => onSelectOrganization(org.organizationId)}
                      >
                        {org.organizationId}
                      </MiniAppTableActionButton>
                    ),
                    billing: (
                      <MiniAppTableText>
                        {org.billingStatus ?? "Missing"}
                      </MiniAppTableText>
                    ),
                    created: (
                      <MiniAppTableText truncate={false}>
                        {formatRootTimestamp(org.createdAt)}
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
      {nextCursor !== null && (
        <MiniAppToolbar>
          <MiniAppButton disabled={loading} onClick={loadMore}>
            Load more
          </MiniAppButton>
        </MiniAppToolbar>
      )}
    </MiniAppSection>
  );
}
