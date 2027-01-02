import {
  type DocumentFieldOption,
  getDocumentFieldOptionLabel,
} from "@tearleads/app-domain/document-types/shared/documentFieldOptions";
import {
  getVisibleVariantFields,
  type VariantDocumentFieldDefinition,
} from "@tearleads/app-domain/document-types/shared/variantDocumentFieldModel";
import { useId, useState } from "react";
import { DocumentFieldOptionSelect } from "./DocumentFieldOptionSelect";
import { StructuredDocumentField } from "./structured/StructuredDocument";
import { StructuredDocumentFieldSheet } from "./structured/StructuredDocumentFieldSheet";
import {
  patchOf,
  type StructuredDocumentFieldsProps,
} from "./structured/StructuredInputFields";
import type {
  StructuredDocumentLayout,
  StructuredFieldSpan,
} from "./structured/structuredDocumentLayout";

/** The picker that chooses a document's type, shown above its fields. */
export interface VariantDocumentTypeField<Key extends string = string> {
  readonly ariaLabel: string;
  readonly key: Key;
  readonly label: string;
  readonly options: ReadonlyArray<DocumentFieldOption>;
}

type FieldValues<Key extends string> = Readonly<Record<Key, string>>;

type VariantFieldItem<Key extends string> =
  | {
      readonly key: Key;
      readonly kind: "type";
      readonly typeField: VariantDocumentTypeField<Key>;
    }
  | {
      readonly field: VariantDocumentFieldDefinition<Key>;
      readonly key: Key;
      readonly kind: "field";
      readonly label: string;
    };

function optionDisplayValue(
  options: ReadonlyArray<DocumentFieldOption>,
  value: string,
): string | undefined {
  const label = getDocumentFieldOptionLabel(options, value);
  return label.length > 0 ? label : undefined;
}

function VariantEditField(params: {
  disabled: boolean;
  field: VariantDocumentFieldDefinition;
  inputId: string;
  label: string;
  onChange: (value: string) => void;
  ready: boolean;
  span?: StructuredFieldSpan | undefined;
  value: string;
}) {
  const { disabled, field, inputId, label, onChange, ready, span, value } =
    params;
  return (
    <StructuredDocumentField inputId={inputId} label={label} span={span}>
      {field.options ? (
        <DocumentFieldOptionSelect
          ariaLabel={label}
          disabled={disabled}
          id={inputId}
          onChange={onChange}
          options={field.options}
          placeholder={ready ? (field.placeholder ?? "Select") : "Loading..."}
          value={value}
        />
      ) : (
        <input
          id={inputId}
          type={field.type ?? "text"}
          value={value}
          placeholder={ready ? field.placeholder : "Loading..."}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </StructuredDocumentField>
  );
}

function renderVariantEditItem<Key extends string>(params: {
  disabled: boolean;
  fields: FieldValues<Key>;
  id: string;
  item: VariantFieldItem<Key>;
  onChange: (patch: Partial<FieldValues<Key>>) => void;
  ready: boolean;
  span: StructuredFieldSpan | undefined;
}) {
  const { disabled, fields, id, item, onChange, ready, span } = params;
  const inputId = `${id}-${item.key}`;
  if (item.kind === "type") {
    return (
      <StructuredDocumentField
        key={item.key}
        inputId={inputId}
        label={item.typeField.label}
        span={span}
      >
        <DocumentFieldOptionSelect
          ariaLabel={item.typeField.ariaLabel}
          disabled={disabled}
          id={inputId}
          onChange={(value) => onChange(patchOf(item.key, value))}
          options={item.typeField.options}
          placeholder={ready ? "Select a type" : "Loading..."}
          value={fields[item.key]}
        />
      </StructuredDocumentField>
    );
  }
  return (
    <VariantEditField
      key={item.key}
      disabled={disabled}
      field={item.field}
      inputId={inputId}
      label={item.label}
      onChange={(value) => onChange(patchOf(item.key, value))}
      ready={ready}
      span={span}
      value={fields[item.key]}
    />
  );
}

function buildVariantReadDescriptor<Key extends string>(
  item: VariantFieldItem<Key>,
  fields: FieldValues<Key>,
  span: StructuredFieldSpan | undefined,
) {
  const value = fields[item.key];
  if (item.kind === "type") {
    return {
      displayValue: optionDisplayValue(item.typeField.options, value),
      fieldKey: item.key,
      label: item.typeField.label,
      span,
      value,
    };
  }
  return {
    displayValue: item.field.options
      ? optionDisplayValue(item.field.options, value)
      : undefined,
    fieldKey: item.key,
    label: item.label,
    span,
    value,
  };
}

/**
 * A typed document's fields, read or edited: its type picker, then the fields
 * that type offers (see {@link getVisibleVariantFields}). `Key` comes from the
 * kind's fields, so the type picker and every definition must name one of them.
 */
export function VariantDocumentFields<
  Key extends string,
  Field extends VariantDocumentFieldDefinition<Key>,
>(
  params: StructuredDocumentFieldsProps<FieldValues<Key>> & {
    definitions: ReadonlyArray<Field>;
    /** A field's label for the document's type; defaults to its own label. */
    getLabel?: (field: Field, variant: string) => string;
    /** Optional UI-only grouping and span hints for the document's fields. */
    layout?: StructuredDocumentLayout<NoInfer<Key>> | undefined;
    typeField: VariantDocumentTypeField<NoInfer<Key>>;
  },
) {
  const { disabled, fields, getLabel, isEditing, layout, onChange, ready } =
    params;
  const { typeField } = params;
  const id = useId();
  // The fields as they stood when this edit began, so an input shown only for
  // its recorded value stays put while the user clears it.
  const [atEditStart, setAtEditStart] = useState<FieldValues<Key> | null>(null);
  if (isEditing && ready && atEditStart === null) setAtEditStart(fields);
  if (!isEditing && atEditStart !== null) setAtEditStart(null);
  const variant = fields[typeField.key];
  const items: ReadonlyArray<VariantFieldItem<Key>> = [
    { key: typeField.key, kind: "type", typeField },
    ...getVisibleVariantFields(
      params.definitions,
      variant,
      fields,
      isEditing ? atEditStart : null,
    ).map((field) => ({
      field,
      key: field.key,
      kind: "field" as const,
      label: getLabel?.(field, variant) ?? field.label,
    })),
  ];

  return (
    <StructuredDocumentFieldSheet
      getKey={(item) => item.key}
      isEditing={isEditing}
      items={items}
      layout={layout}
      renderEditField={(item, span) =>
        renderVariantEditItem({
          disabled,
          fields,
          id,
          item,
          onChange,
          ready,
          span,
        })
      }
      renderReadField={(item, span) =>
        buildVariantReadDescriptor(item, fields, span)
      }
    />
  );
}
