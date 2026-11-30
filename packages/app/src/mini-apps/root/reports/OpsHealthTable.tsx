import { type ReactNode, useMemo } from "react";
import {
  MiniAppInfoHeading,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  type MiniAppColumnSet,
  MiniAppColumnSetCells,
  type MiniAppColumnSetColumn,
  MiniAppTable,
  MiniAppTableActionButton,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
  useMiniAppColumnSet,
} from "../../../components/mini-app/MiniAppTable";
import { ROOT_TABLE_FRAME_CLASS_NAME } from "../tables/rootTableFrame";

export interface OpsHealthColumn<Row> extends MiniAppColumnSetColumn<string> {
  readonly cell: (row: Row) => ReactNode;
}

const ORGANIZATION_COLUMN_ID = "organization";

/**
 * A section's columns behind the organization that leads every row, each of
 * which the section's column menu can hide.
 */
function useOpsHealthColumnSet<Row>(
  id: string,
  columns: ReadonlyArray<OpsHealthColumn<Row>>,
): MiniAppColumnSet<string> {
  return useMemo(
    () => ({
      columns: [
        { id: ORGANIZATION_COLUMN_ID, label: "Organization ID" },
        ...columns,
      ],
      storageKey: `tearleads.root.ops-health.${id}:hidden-columns`,
      toggleableColumnIds: columns.map((column) => column.id),
    }),
    [columns, id],
  );
}

function opsHealthCells<Row>(
  columns: ReadonlyArray<OpsHealthColumn<Row>>,
  row: Row,
): Record<string, ReactNode> {
  const cells: Record<string, ReactNode> = {};
  for (const column of columns) {
    cells[column.id] = <MiniAppTableText>{column.cell(row)}</MiniAppTableText>;
  }
  return cells;
}

/** One ops-health section: its organizations, each linking to its detail. */
export function OpsHealthTable<Row extends { organizationId: string }>({
  columns,
  description,
  empty,
  label,
  onSelectOrganization,
  section,
  sectionId,
}: {
  columns: ReadonlyArray<OpsHealthColumn<Row>>;
  description: string;
  empty: string;
  label: string;
  onSelectOrganization: (organizationId: string) => void;
  section: { readonly rows: ReadonlyArray<Row>; readonly truncated: boolean };
  /** Names the section in the key that keeps its hidden columns. */
  sectionId: string;
}) {
  const columnSet = useOpsHealthColumnSet(sectionId, columns);
  const { columns: tableColumns, visibleColumnIds } =
    useMiniAppColumnSet(columnSet);
  return (
    <>
      <MiniAppInfoHeading>{label}</MiniAppInfoHeading>
      <MiniAppStatus>{description}</MiniAppStatus>
      <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME.inset}>
        <MiniAppTable aria-label={label} columns={tableColumns}>
          {section.rows.length === 0 ? (
            <MiniAppTableEmptyRow colSpan={tableColumns.length}>
              {empty}
            </MiniAppTableEmptyRow>
          ) : (
            section.rows.map((row) => (
              <MiniAppTableRow
                key={row.organizationId}
                interactive
                onActivate={() => onSelectOrganization(row.organizationId)}
              >
                <MiniAppColumnSetCells
                  cells={{
                    [ORGANIZATION_COLUMN_ID]: (
                      <MiniAppTableActionButton
                        onClick={() => onSelectOrganization(row.organizationId)}
                      >
                        {row.organizationId}
                      </MiniAppTableActionButton>
                    ),
                    ...opsHealthCells(columns, row),
                  }}
                  columnIds={visibleColumnIds}
                />
              </MiniAppTableRow>
            ))
          )}
        </MiniAppTable>
      </MiniAppTableFrame>
      {section.truncated && (
        <MiniAppStatus>
          Showing the first {section.rows.length} organizations; more match.
        </MiniAppStatus>
      )}
    </>
  );
}
