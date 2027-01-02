import {
  toWeightUnit,
  WEIGHT_DOCUMENT_KIND,
  WEIGHT_MEASURED_AT_FIELD,
  WEIGHT_MEASUREMENT_FIELD,
  WEIGHT_NOTES_FIELD,
  WEIGHT_TRACKER_NAME_FIELD,
  WEIGHT_UNIT_FIELD,
  WEIGHT_UNITS,
  type WeightUnit,
} from "@tearleads/app-domain/document-types/weight/weightDocumentDefinition";
import { useId } from "react";
import { MiniAppSelect } from "../../components/mini-app/MiniAppLayout";
import {
  StructuredDocument,
  StructuredDocumentField,
} from "../shared/structured/StructuredDocument";
import { TrackerDocument } from "../shared/tracker/TrackerDocument";
import {
  type NamedTrackerFieldsProps,
  TrackerNameEditFields,
} from "../shared/tracker/TrackerNameEditFields";
import {
  namedTrackerFieldsState,
  useTrackerDocument,
} from "../shared/tracker/useTrackerDocument";
import { WeightEntryEditRow } from "./WeightEditRow";
import { WeightGraph } from "./WeightGraph";
import type { WeightQuickEntry } from "./WeightInputs";
import { WeightQuickAdd } from "./WeightQuickAdd";
import { WeightEntryReadRow } from "./WeightReadRow";
import { WeightReadTable } from "./WeightReadTable";
import {
  readTrackerUnitField,
  toWeightEntryRows,
  type WeightEntryRow,
} from "./weightEntries";
import "./Weight.css";

function WeightUnitEditField(params: {
  controlsDisabled: boolean;
  onChangeUnit: (unit: WeightUnit) => void;
  unit: WeightUnit;
}) {
  const inputId = useId();
  return (
    <StructuredDocumentField inputId={inputId} label="New Entry Unit">
      <MiniAppSelect
        id={inputId}
        aria-label="New entry unit"
        value={params.unit}
        onChange={(event) =>
          params.onChangeUnit(toWeightUnit(event.target.value))
        }
        disabled={params.controlsDisabled}
      >
        {WEIGHT_UNITS.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </MiniAppSelect>
    </StructuredDocumentField>
  );
}

export function WeightFields(
  params: NamedTrackerFieldsProps<WeightEntryRow, WeightQuickEntry> & {
    onChangeUnit: (unit: WeightUnit) => void;
    unit: WeightUnit;
  },
) {
  const { onChangeUnit, unit } = params;
  return (
    <TrackerDocument
      {...params}
      editActionId="weight-toggle-edit"
      emptyLabel="No entries"
      graph={<WeightGraph entries={params.rows} unit={unit} />}
      listLabel="Entries"
      renderDocumentFields={({ controlsDisabled, isEditing }) =>
        isEditing ? (
          <TrackerNameEditFields
            ariaLabel="Weight tracker name"
            controlsDisabled={controlsDisabled}
            label="Tracker Name"
            placeholder="Morning weigh-ins"
            tracker={params}
          >
            <WeightUnitEditField
              controlsDisabled={controlsDisabled}
              onChangeUnit={onChangeUnit}
              unit={unit}
            />
          </TrackerNameEditFields>
        ) : null
      }
      renderEditRow={(row) => <WeightEntryEditRow {...row} />}
      renderQuickAdd={(form) => <WeightQuickAdd {...form} unit={unit} />}
      renderReadRow={(row) => <WeightEntryReadRow {...row} />}
      renderReadTable={(table) => <WeightReadTable {...table} />}
    />
  );
}

export function Weight(params: { initialEditing?: boolean | undefined }) {
  const tracker = useTrackerDocument(params.initialEditing);
  const unit = readTrackerUnitField(tracker.structuredFields);

  return (
    <StructuredDocument
      fields={
        <WeightFields
          {...namedTrackerFieldsState(
            tracker,
            WEIGHT_DOCUMENT_KIND,
            WEIGHT_TRACKER_NAME_FIELD,
          )}
          onAddRow={(entry) =>
            tracker.addRow({
              [WEIGHT_MEASUREMENT_FIELD]: entry.weight,
              [WEIGHT_UNIT_FIELD]: unit,
              [WEIGHT_MEASURED_AT_FIELD]: entry.measuredAt,
              [WEIGHT_NOTES_FIELD]: entry.notes,
            })
          }
          onChangeUnit={(nextUnit) =>
            tracker.setFields(WEIGHT_DOCUMENT_KIND, {
              [WEIGHT_UNIT_FIELD]: nextUnit,
            })
          }
          rows={toWeightEntryRows(tracker.rows, tracker.readCell, unit)}
          unit={unit}
        />
      }
    />
  );
}
