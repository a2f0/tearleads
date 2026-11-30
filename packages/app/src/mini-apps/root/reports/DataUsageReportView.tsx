import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import { useCallback, useState } from "react";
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
import { formatByteLength } from "../../../utils/formatByteLength";
import { DATA_USAGE_LABELS } from "../../shared/dataUsageLabels";
import { useRootPage } from "../organizations/useRootPage";
import { ROOT_DATA_USAGE_COLUMNS } from "../tables/rootTableColumns";
import { ROOT_TABLE_FRAME_CLASS_NAME } from "../tables/rootTableFrame";
import { OrganizationSearchForm } from "./OrganizationSearchForm";

function ByteLengthText({ bytes }: { bytes: number }) {
  return (
    <MiniAppTableText title={`${bytes.toLocaleString()} bytes`}>
      {formatByteLength(bytes)}
    </MiniAppTableText>
  );
}
export function DataUsageReportView({
  onSelectOrganization,
}: {
  onSelectOrganization: (organizationId: string) => void;
}) {
  const tearleads = useTearleads();
  const [search, setSearch] = useState("");
  const request = useCallback(
    async (cursor: string | null) => {
      const result = await tearleads.root.listDataUsageReport({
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
  const { columns, visibleColumnIds } = useMiniAppColumnSet(
    ROOT_DATA_USAGE_COLUMNS,
  );
  useWindowRefreshMenuItem({
    disabled: loading,
    onRefresh: refresh,
    refreshing: loading,
  });
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Data usage</h2>
      </MiniAppSectionHeading>
      <MiniAppStatus>
        {DATA_USAGE_LABELS.usageDefinition} Shared data is counted for each
        organization it is attributed to. Organizations are listed newest first.
      </MiniAppStatus>
      <OrganizationSearchForm
        search={search}
        loading={loading}
        onSearch={setSearch}
        onRefresh={refresh}
      />
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME.list}>
        <MiniAppTable aria-label="Data usage by organization" columns={columns}>
          {items.length === 0 ? (
            <MiniAppTableEmptyRow colSpan={columns.length}>
              {loading ? "Loading organizations..." : "No organizations found."}
            </MiniAppTableEmptyRow>
          ) : (
            items.map(({ organization: org, dataUsage }) => (
              <MiniAppTableRow
                key={org.organizationId}
                interactive
                onActivate={() => onSelectOrganization(org.organizationId)}
              >
                <MiniAppColumnSetCells
                  cells={{
                    id: (
                      <MiniAppTableActionButton
                        onClick={() => onSelectOrganization(org.organizationId)}
                      >
                        {org.organizationId}
                      </MiniAppTableActionButton>
                    ),
                    documents: (
                      <ByteLengthText bytes={dataUsage.documents.byteLength} />
                    ),
                    blobs: (
                      <ByteLengthText bytes={dataUsage.blobs.byteLength} />
                    ),
                    total: <ByteLengthText bytes={dataUsage.totalByteLength} />,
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
