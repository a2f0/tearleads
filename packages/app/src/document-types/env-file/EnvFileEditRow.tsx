import type { TrackerEditRowProps } from "../shared/tracker/TrackerDocument";
import { TrackerRowActions } from "../shared/tracker/TrackerFormControls";
import { EnvFileInputs, type EnvFileQuickVariable } from "./EnvFileInputs";
import type { EnvVariableRow } from "./envFileVariables";

export function EnvFileVariableEditRow(
  params: TrackerEditRowProps<EnvVariableRow, keyof EnvFileQuickVariable>,
) {
  const { controlsDisabled, index, row } = params;
  return (
    <div className="env-file-variable-row tracker-edit-row">
      <EnvFileInputs
        controlsDisabled={controlsDisabled}
        labelPrefix={`Env variable ${index + 1}`}
        onChange={params.onUpdate}
        variable={row}
      />
      <TrackerRowActions
        disabled={controlsDisabled}
        onRemove={params.onRemove}
        onSave={params.onSave}
        rowName={`env variable ${index + 1}`}
      />
    </div>
  );
}
