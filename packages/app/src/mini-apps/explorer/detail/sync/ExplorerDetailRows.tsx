import type { ReactNode } from "react";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../../../components/mini-app/MiniAppTable";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";

interface ExplorerDetailRow {
  readonly label: string;
  readonly title?: string | null | undefined;
  readonly value: ReactNode;
}

/** A point in time, or a dash; the title keeps the exact timestamp. */
export function detailDateRow(
  label: string,
  at: string | null,
): ExplorerDetailRow {
  return {
    label,
    title: at,
    value: formatMiniAppDateTime(at, { emptyFallback: "-" }),
  };
}

/** What is known about one lane or queued write; a `null` row is left out. */
export function ExplorerDetailRows(params: {
  rows: ReadonlyArray<ExplorerDetailRow | null>;
}) {
  return (
    <MiniAppKeyValueList>
      {params.rows.map((row) =>
        row === null ? null : (
          <MiniAppKeyValueRow
            key={row.label}
            label={row.label}
            title={row.title}
          >
            {row.value}
          </MiniAppKeyValueRow>
        ),
      )}
    </MiniAppKeyValueList>
  );
}
