import { removeDocumentPhoto } from "@tearleads/app-domain/document-types/shared/documentPhotos";
import {
  readVehicleFieldValues,
  VEHICLE_DOCUMENT_KIND,
  VEHICLE_FIELDS,
  VEHICLE_SLOTS,
  type VehicleDocumentFields,
  vehicleDocumentProjectorDefinition,
} from "@tearleads/app-domain/document-types/vehicle/vehicleDocumentDefinition";
import { VEHICLE_SERVICE_LOG } from "@tearleads/app-domain/document-types/vehicle/vehicleServiceLog";
import { type ReactNode, useContext, useId, useMemo } from "react";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { DocumentContext } from "../../stores/documents/DocumentsProvider";
import { DocumentAvatar } from "../shared/avatar/DocumentAvatar";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { DocumentAttachmentSlots } from "../shared/DocumentAttachmentSlots";
import { RowLogDocument } from "../shared/RowLogDocument";
import {
  StructuredDocument,
  StructuredDocumentField,
} from "../shared/structured/StructuredDocument";
import { StructuredDocumentFieldSheet } from "../shared/structured/StructuredDocumentFieldSheet";
import type { StructuredDocumentLayout } from "../shared/structured/structuredDocumentLayout";
import { useStructuredDocumentAttachments } from "../shared/structured/useAttachedStructuredDocument";
import { useTrackerDocument } from "../shared/tracker/useTrackerDocument";

type VehicleFieldKey = keyof VehicleDocumentFields;

const VEHICLE_LAYOUT: StructuredDocumentLayout<VehicleFieldKey> = {
  sections: [
    { fields: ["year", "make", "model", "vin"], title: "Vehicle" },
    {
      fields: ["licensePlate", "registrationRegion", "expirationDate"],
      title: "Registration",
    },
    {
      fields: ["purchaseDate", "purchasePrice", "purchaseCurrency", "seller"],
      title: "Purchase",
    },
  ],
};

/** The vehicle's own fields, read or edited. */
export function VehicleFields(params: {
  disabled: boolean;
  fields: VehicleDocumentFields;
  isEditing: boolean;
  leading?: ReactNode;
  onChange: (patch: Partial<VehicleDocumentFields>) => void;
  ready: boolean;
}) {
  const { disabled, fields, isEditing, leading, onChange, ready } = params;
  const id = useId();

  return (
    <StructuredDocumentFieldSheet
      getKey={(field) => field.key}
      isEditing={isEditing}
      items={VEHICLE_FIELDS}
      layout={VEHICLE_LAYOUT}
      leading={leading}
      renderEditField={(field, span) => {
        const inputId = `${id}-${field.key}`;
        return (
          <StructuredDocumentField
            key={field.key}
            inputId={inputId}
            label={field.label}
            span={span}
          >
            <input
              id={inputId}
              type={"type" in field ? field.type : "text"}
              inputMode={"inputMode" in field ? field.inputMode : undefined}
              value={fields[field.key]}
              placeholder={
                ready
                  ? "placeholder" in field
                    ? field.placeholder
                    : undefined
                  : "Loading..."
              }
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
              onChange={(event) =>
                onChange({
                  [field.key]:
                    field.key === "purchaseCurrency" || field.key === "vin"
                      ? event.target.value.toUpperCase()
                      : event.target.value,
                })
              }
            />
          </StructuredDocumentField>
        );
      }}
      renderReadField={(field, span) => ({
        fieldKey: field.key,
        label: field.label,
        span,
        value: fields[field.key],
      })}
    />
  );
}

function Vehicle(params: {
  containerId: string | null;
  initialEditing?: boolean | undefined;
  localId: string;
}) {
  const { infra } = useTearleadsRuntime();
  const store = useContext(DocumentContext);
  const tracker = useTrackerDocument(params.initialEditing);
  const fields = useMemo(
    () => readVehicleFieldValues(tracker.structuredFields),
    [tracker.structuredFields],
  );
  const slotsProps = useStructuredDocumentAttachments({
    containerId: params.containerId,
    documentLabel: "vehicle",
    isEditing: tracker.isEditing,
    localId: params.localId,
    slots: VEHICLE_SLOTS,
  });
  const fieldProps = {
    fields,
    onChange: (patch: Partial<VehicleDocumentFields>) =>
      tracker.setFields(VEHICLE_DOCUMENT_KIND, patch),
    ready: tracker.ready,
  };

  const avatar = (
    <DocumentAvatar
      blobStore={infra.blobStore}
      definition={vehicleDocumentProjectorDefinition}
      displayName={
        [fields.make, fields.model].filter(Boolean).join(" ") || "Vehicle"
      }
      imageUrlBySlotId={slotsProps.imageUrlBySlotId}
      isEditing={tracker.isEditing}
    />
  );

  return (
    <StructuredDocument
      attachments={
        <DocumentAttachmentSlots
          {...slotsProps}
          onClearAttachment={(slotId) => {
            if (store) {
              removeDocumentPhoto(
                store,
                vehicleDocumentProjectorDefinition.photos,
                slotId,
              );
            }
          }}
        />
      }
      fields={
        <RowLogDocument
          definition={VEHICLE_SERVICE_LOG}
          editActionId="vehicle-toggle-edit"
          renderFields={({ controlsDisabled, isEditing }) => (
            <VehicleFields
              {...fieldProps}
              disabled={isEditing ? controlsDisabled : true}
              isEditing={isEditing}
              leading={avatar}
            />
          )}
          tracker={tracker}
        />
      }
    />
  );
}

export const VehicleDocumentApp = createDocumentTypeApp(
  VEHICLE_DOCUMENT_KIND,
  Vehicle,
);
