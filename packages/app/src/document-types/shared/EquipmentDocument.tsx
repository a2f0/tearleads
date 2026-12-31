import {
  type DocumentFieldOption,
  getDocumentFieldOptionLabel,
} from "@tearleads/app-domain/document-types/shared/documentFieldOptions";
import { removeDocumentPhoto } from "@tearleads/app-domain/document-types/shared/documentPhotos";
import {
  type EquipmentDocumentFields,
  type EquipmentDocumentTypeDefinition,
  readEquipmentFields,
} from "@tearleads/app-domain/document-types/shared/equipmentDocumentDefinition";
import type { DocumentTypeAppProps } from "@tearleads/app-domain/document-types/types";
import type { ComponentType } from "react";
import { useContext, useId } from "react";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import {
  DocumentContext,
  type useDocument,
} from "../../stores/documents/DocumentsProvider";
import { DocumentAvatar } from "./avatar/DocumentAvatar";
import { createDocumentTypeApp } from "./createDocumentTypeApp";
import { DocumentAttachmentSlots } from "./DocumentAttachmentSlots";
import { DocumentFieldOptionSelect } from "./DocumentFieldOptionSelect";
import {
  StructuredDocument,
  StructuredDocumentField,
  StructuredDocumentFields,
  StructuredDocumentReadFields,
  useStructuredDocumentEditAction,
} from "./structured/StructuredDocument";
import { useAttachedStructuredDocument } from "./structured/useAttachedStructuredDocument";

type EquipmentStructuredFieldSetter = ReturnType<
  typeof useDocument
>["setStructuredFields"];

interface EquipmentFieldInputIds {
  equipmentType: string;
  make: string;
  model: string;
  purchaseDate: string;
  serialNumber: string;
  warrantyExpirationDate: string;
}

interface EquipmentFieldsProps {
  // The capitalized kind name that prefixes every control's accessible name,
  // e.g. "Tool" → "Tool make".
  ariaLabelPrefix: string;
  disabled?: boolean | undefined;
  fields: EquipmentDocumentFields;
  inputIds: EquipmentFieldInputIds;
  isEditing: boolean;
  onChange: (patch: Partial<EquipmentDocumentFields>) => void;
  ready: boolean;
  typeOptions: ReadonlyArray<DocumentFieldOption>;
}

interface EquipmentEditInputSpec {
  readonly ariaSuffix: string;
  readonly key: Exclude<keyof EquipmentDocumentFields, "equipmentType">;
  readonly label: string;
  readonly placeholder?: string | undefined;
  readonly type?: "date" | undefined;
}

const EQUIPMENT_EDIT_INPUTS: ReadonlyArray<EquipmentEditInputSpec> = [
  {
    key: "make",
    label: "Make",
    ariaSuffix: "make",
    placeholder: "Bosch",
  },
  {
    key: "model",
    label: "Model",
    ariaSuffix: "model",
    placeholder: "SHPM88Z75N",
  },
  {
    key: "serialNumber",
    label: "Serial Number",
    ariaSuffix: "serial number",
    placeholder: "FD9912345678",
  },
  {
    key: "purchaseDate",
    label: "Purchase Date",
    ariaSuffix: "purchase date",
    type: "date",
  },
  {
    key: "warrantyExpirationDate",
    label: "Warranty Expiration",
    ariaSuffix: "warranty expiration",
    type: "date",
  },
];

function EquipmentEditFields(params: Omit<EquipmentFieldsProps, "isEditing">) {
  const {
    ariaLabelPrefix,
    disabled = false,
    fields,
    inputIds,
    onChange,
    ready,
    typeOptions,
  } = params;

  return (
    <StructuredDocumentFields>
      <StructuredDocumentField inputId={inputIds.equipmentType} label="Type">
        <DocumentFieldOptionSelect
          ariaLabel={`${ariaLabelPrefix} type`}
          disabled={disabled}
          id={inputIds.equipmentType}
          onChange={(value) => onChange({ equipmentType: value })}
          options={typeOptions}
          placeholder={ready ? "Select a type" : "Loading..."}
          value={fields.equipmentType}
        />
      </StructuredDocumentField>
      {EQUIPMENT_EDIT_INPUTS.map((field) => (
        <StructuredDocumentField
          key={field.key}
          inputId={inputIds[field.key]}
          label={field.label}
        >
          <input
            id={inputIds[field.key]}
            aria-label={`${ariaLabelPrefix} ${field.ariaSuffix}`}
            type={field.type ?? "text"}
            value={fields[field.key]}
            onChange={(event) => onChange({ [field.key]: event.target.value })}
            placeholder={
              field.placeholder
                ? ready
                  ? field.placeholder
                  : "Loading..."
                : undefined
            }
            disabled={disabled}
            autoComplete="off"
          />
        </StructuredDocumentField>
      ))}
    </StructuredDocumentFields>
  );
}

export function EquipmentFields(params: EquipmentFieldsProps) {
  const { fields, isEditing, typeOptions } = params;
  const typeLabel = getDocumentFieldOptionLabel(
    typeOptions,
    fields.equipmentType,
  );

  if (!isEditing) {
    return (
      <StructuredDocumentReadFields
        fields={[
          {
            displayValue: typeLabel.length > 0 ? typeLabel : undefined,
            fieldKey: "equipmentType",
            label: "Type",
            value: fields.equipmentType,
          },
          { fieldKey: "make", label: "Make", value: fields.make },
          { fieldKey: "model", label: "Model", value: fields.model },
          {
            fieldKey: "serialNumber",
            label: "Serial Number",
            value: fields.serialNumber,
          },
          {
            fieldKey: "purchaseDate",
            label: "Purchase Date",
            value: fields.purchaseDate,
          },
          {
            fieldKey: "warrantyExpirationDate",
            label: "Warranty Expiration",
            value: fields.warrantyExpirationDate,
          },
        ]}
      />
    );
  }

  return <EquipmentEditFields {...params} />;
}

export function EquipmentDocumentFieldsPane(params: {
  canWrite: boolean;
  definition: EquipmentDocumentTypeDefinition;
  fields: EquipmentDocumentFields;
  inputIds: EquipmentFieldInputIds;
  isEditing: boolean;
  onToggleEditing: () => void;
  ready: boolean;
  setStructuredFields: EquipmentStructuredFieldSetter;
}) {
  const { definition } = params;
  useStructuredDocumentEditAction({
    disabled: !params.ready || !params.canWrite,
    id: `${definition.kind}-toggle-edit`,
    isEditing: params.isEditing,
    onToggleEditing: params.onToggleEditing,
  });

  return (
    <EquipmentFields
      ariaLabelPrefix={definition.createLabel}
      disabled={!params.ready || !params.canWrite}
      fields={params.fields}
      inputIds={params.inputIds}
      isEditing={params.isEditing && params.canWrite}
      onChange={(patch) => {
        if (params.canWrite) {
          params.setStructuredFields(definition.kind, patch);
        }
      }}
      ready={params.ready}
      typeOptions={definition.typeOptions}
    />
  );
}

interface EquipmentDocumentProps {
  containerId: string | null;
  definition: EquipmentDocumentTypeDefinition;
  initialEditing?: boolean | undefined;
  localId: string;
}

function EquipmentDocument(params: EquipmentDocumentProps) {
  const { definition } = params;
  const { infra } = useTearleadsRuntime();
  const store = useContext(DocumentContext);
  const doc = useAttachedStructuredDocument({
    containerId: params.containerId,
    documentLabel: definition.label,
    initialEditing: params.initialEditing,
    localId: params.localId,
    readFields: readEquipmentFields,
    slots: definition.slots,
  });
  const inputIds = {
    equipmentType: useId(),
    make: useId(),
    model: useId(),
    purchaseDate: useId(),
    serialNumber: useId(),
    warrantyExpirationDate: useId(),
  };
  return (
    <StructuredDocument
      leading={
        <DocumentAvatar
          definition={definition}
          displayName={
            [doc.fields.make, doc.fields.model].filter(Boolean).join(" ") ||
            definition.createLabel
          }
          isEditing={doc.isEditing}
          imageUrlBySlotId={doc.slotsProps.imageUrlBySlotId}
          blobStore={infra.blobStore}
        />
      }
      attachments={
        <DocumentAttachmentSlots
          {...doc.slotsProps}
          onClearAttachment={(slotId) => {
            if (store) removeDocumentPhoto(store, definition.photos, slotId);
          }}
        />
      }
      fields={
        <EquipmentDocumentFieldsPane
          canWrite={doc.canWrite}
          definition={definition}
          fields={doc.fields}
          inputIds={inputIds}
          isEditing={doc.isEditing}
          onToggleEditing={doc.toggleEditing}
          ready={doc.ready}
          setStructuredFields={doc.setStructuredFields}
        />
      }
    />
  );
}

/**
 * The React app for one equipment kind: the shared document bound to that
 * kind's definition (its type options, labels, and untitled title).
 */
export function createEquipmentDocumentTypeApp(
  definition: EquipmentDocumentTypeDefinition,
): ComponentType<DocumentTypeAppProps> {
  function EquipmentDocumentType(params: {
    containerId: string | null;
    initialEditing?: boolean | undefined;
    localId: string;
  }) {
    return <EquipmentDocument {...params} definition={definition} />;
  }

  const App = createDocumentTypeApp(definition.kind, EquipmentDocumentType);
  App.displayName = `${definition.createLabel.replaceAll(/\s+/gu, "")}DocumentApp`;
  return App;
}
