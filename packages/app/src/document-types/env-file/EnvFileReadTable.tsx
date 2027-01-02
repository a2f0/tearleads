import type { TrackerReadTableProps } from "../shared/tracker/TrackerDocument";
import { TrackerIndexTable } from "../shared/tracker/TrackerIndexTable";
import type { TrackerReadColumn } from "../shared/tracker/TrackerReadTable";
import {
  type TrackerColumnContext,
  type TrackerIndexRow,
  toTrackerIndexRows,
  trackerOrdinalColumn,
  trackerUpdatedColumn,
} from "../shared/tracker/trackerIndexColumns";
import { compareTrackerText } from "../shared/tracker/trackerValues";
import { EnvFileVariableReadValue } from "./EnvFileVariableReadValue";
import {
  type EnvVariableRow,
  getEnvFileReadValue,
  getEnvFileVariableReadValue,
  getEnvVariableTitle,
  toEnvVariableDetailFields,
} from "./envFileVariables";

function getEnvFileColumns(
  context: TrackerColumnContext,
): ReadonlyArray<TrackerReadColumn<TrackerIndexRow<EnvVariableRow>>> {
  return [
    trackerOrdinalColumn<EnvVariableRow>("Variable order"),
    // Carries no width, so the key is the column that absorbs whatever the
    // measured ones leave — which means the value beside it, whose reveal and
    // copy buttons cannot shrink, never has to.
    {
      cell: (row) => {
        const key = row.entry.key.trim();
        return {
          unranked: key.length === 0,
          text: getEnvFileReadValue(row.entry.key),
          ...(key.length > 0 ? { title: key } : {}),
        };
      },
      compare: (left, right) =>
        compareTrackerText(left.entry.key, right.entry.key),
      fold: "primary",
      header: "Key",
      id: "key",
      monospace: true,
    },
    // Deliberately unsortable — no `compare`: every value on screen is masked, so
    // ordering by one would shuffle the rows by something the reader cannot see.
    // Its width is measured (unlike the key's) because it has to hold a full
    // masked value beside two touch-sized controls; absorbing the table's slack
    // instead collapsed it to nothing on a narrow pane and spilled its buttons
    // over the column beside it.
    {
      cell: (row) => ({
        content: (
          <EnvFileVariableReadValue index={row.index} variable={row.entry} />
        ),
        // The folded row announces the column by this, so it is the masked value
        // the cell shows rather than the secret behind it.
        text: getEnvFileVariableReadValue(row.entry),
      }),
      // Its own folded line, not a half-width share of the primary one: the
      // masked value ends in the four characters that tell two variables apart,
      // and beside a key — with two touch-sized controls of its own to seat — that
      // is exactly the end a half-width cell truncates away.
      fold: "secondary",
      header: "Value",
      id: "value",
      // For the same reason its edges cannot be dragged: a narrowed cell would
      // cut the two controls off while the keyboard could still reach them.
      resizable: false,
      width: "15rem",
    },
    trackerUpdatedColumn<EnvVariableRow>(context),
  ];
}

/** The .env document's index view: a sortable table of its variables. */
export function EnvFileReadTable(
  params: TrackerReadTableProps<EnvVariableRow>,
) {
  return (
    <TrackerIndexTable
      {...params}
      buildRows={toTrackerIndexRows}
      columnStorageKey="tearleads.env-file.variables:hidden-columns:v2"
      columnWidthsStorageKey="tearleads.env-file.variables:column-widths"
      detailFields={toEnvVariableDetailFields}
      detailLabel="Details"
      detailTitle={(row) => getEnvVariableTitle(row.entry, row.index)}
      emptyLabel="No variables"
      getColumns={getEnvFileColumns}
      listLabel="Variables"
      rowLabel="Env variable"
    />
  );
}
