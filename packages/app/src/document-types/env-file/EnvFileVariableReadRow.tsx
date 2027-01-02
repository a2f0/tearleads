import type { TrackerReadRowProps } from "../shared/tracker/TrackerDocument";
import { TrackerReadCard } from "../shared/tracker/TrackerReadCard";
import { EnvFileVariableReadValue } from "./EnvFileVariableReadValue";
import {
  type EnvVariableRow,
  getEnvFileReadValue,
  getEnvVariableTitle,
  toEnvVariableDetailFields,
} from "./envFileVariables";

export function EnvFileVariableReadRow(
  params: TrackerReadRowProps<EnvVariableRow>,
) {
  const { index, resolveRowWriter, row } = params;
  return (
    <TrackerReadCard
      {...params}
      cells={[
        {
          label: "Key",
          text: getEnvFileReadValue(row.key),
          title: row.key.trim() || undefined,
        },
        {
          content: <EnvFileVariableReadValue index={index} variable={row} />,
          label: "Value",
        },
      ]}
      className="env-file-variable-read-row tracker-read-row--two-cells"
      detailFields={toEnvVariableDetailFields(row, resolveRowWriter)}
      detailLabel="Details"
      detailTitle={getEnvVariableTitle(row, index)}
      rowLabel="Env variable"
    />
  );
}
