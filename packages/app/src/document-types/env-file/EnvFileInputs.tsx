import {
  ENV_FILE_VARIABLE_KEY_FIELD,
  ENV_FILE_VARIABLE_NAME_PATTERN,
  ENV_FILE_VARIABLE_VALUE_FIELD,
  isValidEnvFileVariableName,
} from "@tearleads/client-sdk";
import { TrackerInputField } from "../shared/tracker/TrackerFormControls";
import { EnvFileValueField } from "./EnvFileValueField";

export interface EnvFileQuickVariable {
  key: string;
  value: string;
}

/** The inputs of one variable: one that is being added, or one being edited. */
export function EnvFileInputs(params: {
  controlsDisabled: boolean;
  /** Starts the name of each input, as in "Env variable 1". */
  labelPrefix: string;
  onChange: (field: keyof EnvFileQuickVariable, value: string) => void;
  variable: EnvFileQuickVariable;
}) {
  const { controlsDisabled, labelPrefix, onChange, variable } = params;
  const keyIsInvalid =
    variable.key.length > 0 && !isValidEnvFileVariableName(variable.key);
  return (
    <>
      <TrackerInputField
        aria-invalid={keyIsInvalid ? "true" : undefined}
        aria-label={`${labelPrefix} key`}
        autoCapitalize="off"
        autoComplete="off"
        className="env-file-variable-key-field"
        disabled={controlsDisabled}
        label="Key"
        onChange={(event) =>
          onChange(ENV_FILE_VARIABLE_KEY_FIELD, event.target.value)
        }
        pattern={ENV_FILE_VARIABLE_NAME_PATTERN}
        placeholder="API_TOKEN"
        spellCheck={false}
        title="Use a POSIX variable name like API_TOKEN."
        value={variable.key}
      />
      <EnvFileValueField
        ariaLabel={`${labelPrefix} value`}
        disabled={controlsDisabled}
        onChange={(event) =>
          onChange(ENV_FILE_VARIABLE_VALUE_FIELD, event.target.value)
        }
        value={variable.value}
      />
    </>
  );
}
