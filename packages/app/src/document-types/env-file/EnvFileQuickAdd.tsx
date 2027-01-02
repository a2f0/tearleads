import { isValidEnvFileVariableName } from "@tearleads/client-sdk";
import type { TrackerQuickAddProps } from "../shared/tracker/TrackerDocument";
import { TrackerQuickAdd } from "../shared/tracker/TrackerQuickAdd";
import { EnvFileInputs, type EnvFileQuickVariable } from "./EnvFileInputs";

const EMPTY_VARIABLE: EnvFileQuickVariable = { key: "", value: "" };

export function EnvFileQuickAdd(
  params: TrackerQuickAddProps<EnvFileQuickVariable>,
) {
  return (
    <TrackerQuickAdd
      {...params}
      addLabel="Add Variable"
      className="env-file-variable-row"
      emptyEntry={EMPTY_VARIABLE}
      isValid={(variable) => isValidEnvFileVariableName(variable.key)}
      renderFields={(variable, onChange) => (
        <EnvFileInputs
          controlsDisabled={params.controlsDisabled}
          labelPrefix="Quick add env variable"
          onChange={onChange}
          variable={variable}
        />
      )}
      saveLabel="Save Variable"
    />
  );
}
