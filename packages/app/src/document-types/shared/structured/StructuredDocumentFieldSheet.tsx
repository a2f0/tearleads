import { KEYBOARD_TAB_SCOPE_ATTR } from "@tearleads/windowing";
import { type ReactNode, useId } from "react";
import { classNames } from "../../../components/shared/classNames";
import {
  StructuredDocumentFields,
  StructuredDocumentReadField,
  type StructuredDocumentReadFieldDescriptor,
  StructuredDocumentReadFields,
} from "./StructuredDocument";
import {
  getStructuredFieldSpan,
  groupStructuredItems,
  type ResolvedStructuredFieldSection,
  type StructuredDocumentLayout,
  type StructuredFieldSpan,
} from "./structuredDocumentLayout";

export interface StructuredDocumentFieldSheetProps<Key extends string, Item> {
  readonly getKey: (item: Item) => Key;
  readonly isEditing: boolean;
  readonly items: ReadonlyArray<Item>;
  readonly layout?: StructuredDocumentLayout<Key> | undefined;
  /**
   * Optional identity media (for example, a vehicle avatar) placed beside the
   * first section on wide panes. Mounted in one persistent slot so toggling
   * read/edit mode never remounts it.
   */
  readonly leading?: ReactNode;
  readonly renderEditField: (
    item: Item,
    span: StructuredFieldSpan | undefined,
  ) => ReactNode;
  readonly renderReadField: (
    item: Item,
    span: StructuredFieldSpan | undefined,
  ) => StructuredDocumentReadFieldDescriptor;
}

function StructuredDocumentSectionCard<Key extends string, Item>(params: {
  readonly getKey: (item: Item) => Key;
  readonly headingId: string;
  readonly isEditing: boolean;
  readonly layout: StructuredDocumentLayout<Key> | undefined;
  readonly leading?: ReactNode;
  readonly renderEditField: (
    item: Item,
    span: StructuredFieldSpan | undefined,
  ) => ReactNode;
  readonly renderReadField: (
    item: Item,
    span: StructuredFieldSpan | undefined,
  ) => StructuredDocumentReadFieldDescriptor;
  readonly section: ResolvedStructuredFieldSection<Item>;
}) {
  const {
    getKey,
    headingId,
    isEditing,
    layout,
    leading,
    renderEditField,
    renderReadField,
    section,
  } = params;
  const sectionBody = (
    <div className="structured-document-section-body">
      <h3 className="structured-document-section-heading" id={headingId}>
        {section.title}
      </h3>
      {isEditing ? (
        <div className="structured-document-edit-grid">
          {section.items.map((item) =>
            renderEditField(item, getStructuredFieldSpan(layout, getKey(item))),
          )}
        </div>
      ) : (
        <dl className="structured-document-property-grid">
          {section.items.map((item) => {
            const descriptor = renderReadField(
              item,
              getStructuredFieldSpan(layout, getKey(item)),
            );
            return (
              <StructuredDocumentReadField
                key={descriptor.fieldKey ?? descriptor.label}
                {...descriptor}
              />
            );
          })}
        </dl>
      )}
    </div>
  );

  return (
    <section
      aria-labelledby={headingId}
      className={classNames(
        "structured-document-section",
        Boolean(leading) && "structured-document-section--with-leading",
      )}
    >
      {leading ? (
        <div className="structured-document-section-layout">
          <div className="structured-document-section-leading">{leading}</div>
          {sectionBody}
        </div>
      ) : (
        sectionBody
      )}
    </section>
  );
}

/**
 * Shared read/edit property sheet for a structured document.
 *
 * Without `layout.sections`, renders the standard flat responsive property
 * grid. With `layout.sections`, renders grouped section cards in both read and
 * edit modes while preserving a single `.structured-document-read-fields` /
 * `.structured-document-fields` container and keeping `leading` mounted across
 * mode switches.
 */
export function StructuredDocumentFieldSheet<Key extends string, Item>(
  params: StructuredDocumentFieldSheetProps<Key, Item>,
) {
  const {
    getKey,
    isEditing,
    items,
    layout,
    leading,
    renderEditField,
    renderReadField,
  } = params;
  const headingPrefix = useId();
  const sections = groupStructuredItems(items, getKey, layout?.sections);

  if (sections === null) {
    const content = isEditing ? (
      <StructuredDocumentFields>
        {items.map((item) =>
          renderEditField(item, getStructuredFieldSpan(layout, getKey(item))),
        )}
      </StructuredDocumentFields>
    ) : (
      <StructuredDocumentReadFields
        fields={items.map((item) =>
          renderReadField(item, getStructuredFieldSpan(layout, getKey(item))),
        )}
      />
    );

    if (!leading) {
      return content;
    }

    return (
      <div className="structured-document-lead-band">
        <div className="structured-document-lead">{leading}</div>
        <div className="structured-document-lead-body">{content}</div>
      </div>
    );
  }

  return (
    <div
      className={classNames(
        isEditing
          ? "structured-document-fields"
          : "structured-document-read-fields",
        "structured-document-sheet",
      )}
      {...(isEditing ? { [KEYBOARD_TAB_SCOPE_ATTR]: "true" } : {})}
    >
      <div className="structured-document-sections">
        {sections.map((section, index) => (
          <StructuredDocumentSectionCard
            key={section.title}
            getKey={getKey}
            headingId={`${headingPrefix}-section-${index}`}
            isEditing={isEditing}
            layout={layout}
            leading={index === 0 ? leading : undefined}
            renderEditField={renderEditField}
            renderReadField={renderReadField}
            section={section}
          />
        ))}
      </div>
    </div>
  );
}
