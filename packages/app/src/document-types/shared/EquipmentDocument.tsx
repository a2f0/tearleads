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
import { DocumentContext } from "../../stores/documents/DocumentsProvider";
import { DocumentAvatar } from "./avatar/DocumentAvatar";
import {
  createDocumentTypeApp,
  type DocumentTypeContentProps,
} from "./createDocumentTypeApp";
import { DocumentAttachmentSlots } from "./DocumentAttachmentSlots";
import { DocumentFieldOptionSelect } from "./DocumentFieldOptionSelect";
import { AttachedDocumentFields } from "./structured/createAttachedDocumentApp";
import {
  StructuredDocument,
  StructuredDocumentField,
  StructuredDocumentFields,
  StructuredDocumentReadFields,
} from "./structured/StructuredDocument";
import {
  type StructuredDocumentFieldsProps,
  type StructuredInputDefinition,
  StructuredInputs,
} from "./structured/StructuredInputFields";
import { useAttachedStructuredDocument } from "./structured/useAttachedStructuredDocument";

interface EquipmentFieldsProps
  extends StructuredDocumentFieldsProps<EquipmentDocumentFields> {
  // The capitalized kind name that prefixes every control's accessible name,
  // e.g. "Tool" → "Tool make".
  ariaLabelPrefix: string;
  typeOptions: ReadonlyArray<DocumentFieldOption>;
}

/** The fields below the type, each with how its accessible name ends. */
const EQUIPMENT_INPUTS: ReadonlyArray<
  StructuredInputDefinition<
    Exclude<keyof EquipmentDocumentFields, "equipmentType">
  > & { readonly ariaSuffix: string }
> = [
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

export function EquipmentFields(params: EquipmentFieldsProps) {
  const { ariaLabelPrefix, disabled, fields, onChange, typeOptions } = params;
  const typeInputId = useId();

  if (!params.isEditing) {
    const typeLabel = getDocumentFieldOptionLabel(
      typeOptions,
      fields.equipmentType,
    );
    return (
      <StructuredDocumentReadFields
        fields={[
          {
            displayValue: typeLabel.length > 0 ? typeLabel : undefined,
            fieldKey: "equipmentType",
            label: "Type",
            value: fields.equipmentType,
          },
          ...EQUIPMENT_INPUTS.map(({ key, label }) => ({
            fieldKey: key,
            label,
            value: fields[key],
          })),
        ]}
      />
    );
  }

  return (
    <StructuredDocumentFields>
      <StructuredDocumentField inputId={typeInputId} label="Type">
        <DocumentFieldOptionSelect
          ariaLabel={`${ariaLabelPrefix} type`}
          disabled={disabled}
          id={typeInputId}
          onChange={(value) => onChange({ equipmentType: value })}
          options={typeOptions}
          placeholder={params.ready ? "Select a type" : "Loading..."}
          value={fields.equipmentType}
        />
      </StructuredDocumentField>
      <StructuredInputs
        {...params}
        definitions={EQUIPMENT_INPUTS.map((input) => ({
          ...input,
          ariaLabel: `${ariaLabelPrefix} ${input.ariaSuffix}`,
          autoComplete: "off",
        }))}
      />
    </StructuredDocumentFields>
  );
}

function EquipmentDocument(
  params: DocumentTypeContentProps & {
    definition: EquipmentDocumentTypeDefinition;
    Fields: ComponentType<
      StructuredDocumentFieldsProps<EquipmentDocumentFields>
    >;
  },
) {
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
        <AttachedDocumentFields
          doc={doc}
          Fields={params.Fields}
          kind={definition.kind}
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
  function Fields(
    params: StructuredDocumentFieldsProps<EquipmentDocumentFields>,
  ) {
    return (
      <EquipmentFields
        {...params}
        ariaLabelPrefix={definition.createLabel}
        typeOptions={definition.typeOptions}
      />
    );
  }

  function EquipmentDocumentType(params: DocumentTypeContentProps) {
    return (
      <EquipmentDocument {...params} definition={definition} Fields={Fields} />
    );
  }

  const App = createDocumentTypeApp(definition.kind, EquipmentDocumentType);
  App.displayName = `${definition.createLabel.replaceAll(/\s+/gu, "")}DocumentApp`;
  return App;
}
