import {
  ENV_FILE_DOCUMENT_KIND,
  ENV_FILE_NAME_FIELD,
  ENV_FILE_VARIABLE_KEY_FIELD,
  ENV_FILE_VARIABLE_VALUE_FIELD,
} from "@tearleads/client-sdk";
import { StructuredDocument } from "../shared/structured/StructuredDocument";
import { TrackerDocument } from "../shared/tracker/TrackerDocument";
import {
  type NamedTrackerFieldsProps,
  TrackerNameEditFields,
} from "../shared/tracker/TrackerNameEditFields";
import {
  namedTrackerFieldsState,
  useTrackerDocument,
} from "../shared/tracker/useTrackerDocument";
import { EnvFileVariableEditRow } from "./EnvFileEditRow";
import type { EnvFileQuickVariable } from "./EnvFileInputs";
import { EnvFileQuickAdd } from "./EnvFileQuickAdd";
import { EnvFileReadTable } from "./EnvFileReadTable";
import { EnvFileVariableReadRow } from "./EnvFileVariableReadRow";
import { type EnvVariableRow, toEnvVariableRows } from "./envFileVariables";
import "./EnvFile.css";

export function EnvFileFields(
  params: NamedTrackerFieldsProps<EnvVariableRow, EnvFileQuickVariable>,
) {
  return (
    <TrackerDocument
      {...params}
      editActionId="env-file-toggle-edit"
      emptyLabel="No variables"
      listLabel="Variables"
      renderDocumentFields={({ controlsDisabled, isEditing }) =>
        isEditing ? (
          <TrackerNameEditFields
            ariaLabel=".env file name"
            controlsDisabled={controlsDisabled}
            label="File Name"
            placeholder=".env"
            tracker={params}
          />
        ) : null
      }
      renderEditRow={(row) => <EnvFileVariableEditRow {...row} />}
      renderQuickAdd={(form) => <EnvFileQuickAdd {...form} />}
      renderReadRow={(row) => <EnvFileVariableReadRow {...row} />}
      renderReadTable={(table) => <EnvFileReadTable {...table} />}
    />
  );
}

export function EnvFile(params: { initialEditing?: boolean | undefined }) {
  const tracker = useTrackerDocument(params.initialEditing);

  return (
    <StructuredDocument
      fields={
        <EnvFileFields
          {...namedTrackerFieldsState(
            tracker,
            ENV_FILE_DOCUMENT_KIND,
            ENV_FILE_NAME_FIELD,
          )}
          onAddRow={(variable) =>
            tracker.addRow({
              [ENV_FILE_VARIABLE_KEY_FIELD]: variable.key,
              [ENV_FILE_VARIABLE_VALUE_FIELD]: variable.value,
            })
          }
          rows={toEnvVariableRows(tracker.rows, tracker.readCell)}
        />
      }
    />
  );
}
