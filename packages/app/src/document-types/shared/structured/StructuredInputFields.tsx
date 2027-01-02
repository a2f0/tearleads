import { useId } from "react";
import {
  StructuredDocumentField,
  StructuredDocumentFields,
  StructuredDocumentReadFields,
} from "./StructuredDocument";

/** What a component that shows a document's fields is given, read or edited. */
export interface StructuredDocumentFieldsProps<Fields> {
  disabled: boolean;
  fields: Fields;
  isEditing: boolean;
  onChange: (patch: Partial<Fields>) => void;
  ready: boolean;
}

/** One text or date field of a document. */
export interface StructuredInputDefinition<Key extends string> {
  /** The input's accessible name; absent, its label names it. */
  readonly ariaLabel?: string | undefined;
  readonly autoComplete?: string | undefined;
  readonly key: Key;
  readonly label: string;
  readonly placeholder?: string | undefined;
  readonly type?: "date" | undefined;
}

/** A patch that sets one field. */
export function patchOf<Key extends string>(
  key: Key,
  value: string,
): Partial<Record<Key, string>> {
  const patch: Partial<Record<Key, string>> = {};
  patch[key] = value;
  return patch;
}

function StructuredInput<Key extends string>(params: {
  definition: StructuredInputDefinition<Key>;
  disabled: boolean;
  inputId: string;
  onChange: (value: string) => void;
  ready: boolean;
  value: string;
}) {
  const { definition, inputId } = params;
  const { placeholder, type = "text" } = definition;
  return (
    <StructuredDocumentField inputId={inputId} label={definition.label}>
      <input
        id={inputId}
        aria-label={definition.ariaLabel}
        type={type}
        value={params.value}
        onChange={(event) => params.onChange(event.target.value)}
        // A date input shows its own format in place of a placeholder.
        placeholder={
          type === "date" || params.ready ? placeholder : "Loading..."
        }
        disabled={params.disabled}
        autoComplete={definition.autoComplete}
      />
    </StructuredDocumentField>
  );
}

/** Inputs for some of a document's fields, in the order they are defined. */
export function StructuredInputs<Key extends string>(
  params: Omit<
    StructuredDocumentFieldsProps<Readonly<Record<Key, string>>>,
    "isEditing"
  > & { definitions: ReadonlyArray<StructuredInputDefinition<Key>> },
) {
  const { definitions, disabled, fields, onChange, ready } = params;
  const id = useId();
  return definitions.map((definition) => (
    <StructuredInput
      key={definition.key}
      definition={definition}
      disabled={disabled}
      inputId={`${id}-${definition.key}`}
      onChange={(value) => onChange(patchOf(definition.key, value))}
      ready={ready}
      value={fields[definition.key]}
    />
  ));
}

/** A document that is a list of text and date fields, read or edited. */
export function StructuredInputFields<Key extends string>(
  params: StructuredDocumentFieldsProps<Readonly<Record<Key, string>>> & {
    definitions: ReadonlyArray<StructuredInputDefinition<Key>>;
  },
) {
  const { definitions, fields, isEditing } = params;
  return isEditing ? (
    <StructuredDocumentFields>
      <StructuredInputs {...params} />
    </StructuredDocumentFields>
  ) : (
    <StructuredDocumentReadFields
      fields={definitions.map(({ key, label }) => ({
        fieldKey: key,
        label,
        value: fields[key],
      }))}
    />
  );
}
