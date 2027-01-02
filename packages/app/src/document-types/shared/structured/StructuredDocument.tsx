import {
  KEYBOARD_TAB_SCOPE_ATTR,
  useWindowTitleBarAction,
} from "@tearleads/windowing";
import {
  type PropsWithChildren,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
} from "react";
import {
  CheckIcon,
  PencilSimpleIcon,
} from "../../../components/icons/themedIcons";
import { classNames } from "../../../components/shared/classNames";
import {
  DocumentContext,
  useDocumentReadOnly,
} from "../../../stores/documents/DocumentsProvider";
import { useDocumentRowPlace } from "../DocumentRowPlace";
import { DocumentFind } from "../find/DocumentFind";
import { useDomDocumentFind } from "../find/useDomDocumentFind";
import "./StructuredDocument.css";
import "./StructuredDocumentFields.css";
import { useInlineDocumentBlame } from "../blame/useInlineDocumentBlame";
import {
  buildStructuredDocumentBlameContext,
  StructuredDocumentBlameBanner,
  StructuredDocumentBlameContext,
  useStructuredDocumentBlameContext,
} from "./StructuredDocumentBlame";
import {
  initialStructuredDocumentEditingState,
  transitionStructuredDocumentEditing,
} from "./structuredDocumentEditingMachine";
import type { StructuredFieldSpan } from "./structuredDocumentLayout";

export interface StructuredDocumentReadFieldDescriptor {
  readonly action?: ReactNode;
  readonly displayValue?: string | undefined;
  readonly fieldKey?: string | undefined;
  readonly label: string;
  readonly masked?: boolean | undefined;
  readonly span?: StructuredFieldSpan | undefined;
  readonly title?: string | undefined;
  readonly value: string | null | undefined;
}

interface StructuredDocumentProps {
  // Trailing file lists (scans, photos) — rendered below the fields.
  attachments?: ReactNode;
  fields: ReactNode;
  // Disable generic read-mode DOM find for document types that own their own
  // specialized Find bar (JSON files, raw Loro view, inline PDFs).
  findEnabled?: boolean | undefined;
  // Identity media that heads the document, such as a contact's avatar.
  // Distinct from `attachments` so it keeps the leading position the Contacts
  // mini-app's detail panel gives it.
  leading?: ReactNode;
}

const STRUCTURED_DOCUMENT_EMPTY_VALUE = "None";

/**
 * A structured document's edit mode. `initialEditing` is a request (a new
 * document opens in edit mode): it applies when the hook mounts with it or it
 * turns true, waiting for write access if needed, and is not re-applied when
 * write access later changes. Returns `[isEditing, enterEditing,
 * toggleEditing]`; both actions are reference-stable so the toolbar action
 * they feed does not re-register on every render, and both are ignored while
 * the document is not writable.
 */
export function useStructuredDocumentEditing(
  canWrite: boolean,
  initialEditing = false,
) {
  const [state, dispatch] = useReducer(
    transitionStructuredDocumentEditing,
    { canWrite, initialEditing },
    initialStructuredDocumentEditingState,
  );

  // Write access first, so a render that grants access and requests editing
  // together resolves to editing.
  useEffect(() => {
    dispatch({ canWrite, type: "write-access-changed" });
  }, [canWrite]);

  useEffect(() => {
    if (initialEditing) {
      dispatch({ type: "initial-edit-requested" });
    }
  }, [initialEditing]);

  const enterEditing = useCallback(
    () => dispatch({ type: "edit-entered" }),
    [],
  );
  const toggleEditing = useCallback(() => dispatch({ type: "toggled" }), []);

  return [state.status === "editing", enterEditing, toggleEditing] as const;
}

export function StructuredDocumentLeadBand(params: {
  readonly children: ReactNode;
  readonly leading: ReactNode;
}) {
  return (
    <div className="structured-document-lead-band">
      <div className="structured-document-lead-grid">
        <div className="structured-document-lead">{params.leading}</div>
        <div className="structured-document-lead-body">{params.children}</div>
      </div>
    </div>
  );
}

// The type label and load/sync status this once rendered duplicated the host
// chrome above it (the Explorer detail header already shows the document title
// and a durable sync badge), so the document owns only its own body now.
export function StructuredDocument(params: StructuredDocumentProps) {
  const { attachments, fields, findEnabled = true, leading } = params;
  const rootRef = useRef<HTMLDivElement>(null);
  const activeDocument = useContext(DocumentContext);
  const { isRowShown } = useDocumentRowPlace();
  const find = useDomDocumentFind({
    containerRef: rootRef,
    documentKey: activeDocument,
    enabled: findEnabled && !isRowShown,
    toolbarActionId: "structured-document-find",
  });
  const inlineBlame = useInlineDocumentBlame({
    enabled: !isRowShown,
    id: "structured-document-blame",
  });
  const blameContext = useMemo(
    () =>
      buildStructuredDocumentBlameContext(
        inlineBlame.state,
        inlineBlame.currentAuthorId,
        inlineBlame.displayNames,
      ),
    [inlineBlame.currentAuthorId, inlineBlame.displayNames, inlineBlame.state],
  );

  return (
    <StructuredDocumentBlameContext.Provider value={blameContext}>
      <div className="structured-document" ref={rootRef} tabIndex={-1}>
        <DocumentFind className="structured-document-find-bar" find={find} />
        {inlineBlame.isOpen ? (
          <StructuredDocumentBlameBanner
            currentAuthorId={inlineBlame.currentAuthorId}
            displayNames={inlineBlame.displayNames}
            onClose={inlineBlame.close}
            state={inlineBlame.state}
          />
        ) : null}
        {leading ? (
          <StructuredDocumentLeadBand leading={leading}>
            {fields}
          </StructuredDocumentLeadBand>
        ) : (
          fields
        )}
        {attachments ?? null}
      </div>
    </StructuredDocumentBlameContext.Provider>
  );
}

const STRUCTURED_DOCUMENT_EDIT_ACTION = "Edit";
const STRUCTURED_DOCUMENT_DONE_ACTION = "Done";

/**
 * Register a document's edit toggle as a pane-header toolbar action (the
 * pencil, becoming a check while editing). Documents that also provide an
 * explicit body finish action should pass the same `editingLabel` so both
 * controls describe the shared transition consistently.
 *
 * Every structured document places this control identically, so the toolbar
 * registration lives here instead of being repeated per document type. Pass a
 * reference-stable `onToggleEditing` — the action is memoized on it, and a new
 * closure each render would re-register the toolbar action on every render.
 *
 * A host-forced read-only document (e.g. one opened from the Trash) drops the
 * affordance entirely rather than showing it disabled: the whole document is
 * read-only, not merely un-editable right now. `hidden` does the same for a
 * host that supplies its own edit control, and so does the detail of a row
 * while it stands in for the document.
 */
export function useStructuredDocumentEditAction(params: {
  disabled: boolean;
  editingLabel?: string | undefined;
  hidden?: boolean | undefined;
  id: string;
  isEditing: boolean;
  onToggleEditing: () => void;
}): void {
  const {
    disabled,
    editingLabel = STRUCTURED_DOCUMENT_DONE_ACTION,
    hidden = false,
    id,
    isEditing,
    onToggleEditing,
  } = params;
  const readOnly = useDocumentReadOnly();
  const { isRowShown } = useDocumentRowPlace();
  const editAction = useMemo(
    () => ({
      disabled,
      icon: isEditing ? (
        <CheckIcon aria-hidden size={18} />
      ) : (
        <PencilSimpleIcon aria-hidden size={18} />
      ),
      id,
      label: isEditing ? editingLabel : STRUCTURED_DOCUMENT_EDIT_ACTION,
      onClick: onToggleEditing,
      priority: 100,
    }),
    [disabled, editingLabel, id, isEditing, onToggleEditing],
  );

  useWindowTitleBarAction(readOnly || hidden || isRowShown ? null : editAction);
}

function resolveReadFieldDisplay(
  params: StructuredDocumentReadFieldDescriptor,
): {
  readonly displayValue: string;
  readonly isEmpty: boolean;
  readonly title: string | undefined;
} {
  const value = params.value ?? "";
  const trimmed = value.trim();
  const isEmpty =
    trimmed.length === 0 &&
    (params.displayValue === undefined ||
      params.displayValue === STRUCTURED_DOCUMENT_EMPTY_VALUE);
  const displayValue =
    params.displayValue ??
    (trimmed.length > 0 ? value : STRUCTURED_DOCUMENT_EMPTY_VALUE);
  const rawTitle =
    params.title ?? (params.displayValue === undefined ? trimmed : undefined);
  return {
    displayValue,
    isEmpty,
    title: rawTitle && rawTitle.length > 0 ? rawTitle : undefined,
  };
}

export function StructuredDocumentReadField(
  params: StructuredDocumentReadFieldDescriptor,
) {
  const blame = useStructuredDocumentBlameContext();
  const writerBadge = blame.active
    ? blame.resolveFieldWriter(params.fieldKey)
    : null;
  const { displayValue, isEmpty, title } = resolveReadFieldDisplay(params);

  return (
    <div
      className={classNames(
        "structured-document-read-field",
        params.span && `structured-document-read-field--${params.span}`,
      )}
    >
      <dt className="structured-document-read-field-label">{params.label}</dt>
      <dd className="structured-document-read-field-body">
        <div className="structured-document-read-field-row">
          <span
            className={classNames(
              "structured-document-read-field-value",
              isEmpty && "structured-document-read-field-value--empty",
            )}
            title={title}
          >
            {params.masked ? (
              <span data-find-ignore="true">{displayValue}</span>
            ) : (
              displayValue
            )}
          </span>
          {params.action ? (
            <span className="structured-document-read-field-actions">
              {params.action}
            </span>
          ) : null}
        </div>
        {writerBadge ? (
          <span
            className="structured-document-field-writer"
            title={writerBadge.title}
          >
            {writerBadge.label}
          </span>
        ) : null}
      </dd>
    </div>
  );
}

export function StructuredDocumentReadFields(params: {
  fields: ReadonlyArray<StructuredDocumentReadFieldDescriptor>;
}) {
  return (
    <div className="structured-document-read-fields">
      <dl className="structured-document-property-grid structured-document-property-grid--ruled">
        {params.fields.map((field) => (
          <StructuredDocumentReadField
            key={field.fieldKey ?? field.label}
            action={field.action}
            displayValue={field.displayValue}
            fieldKey={field.fieldKey}
            label={field.label}
            masked={field.masked}
            span={field.span}
            title={field.title}
            value={field.value}
          />
        ))}
      </dl>
    </div>
  );
}

export function StructuredDocumentFields({ children }: PropsWithChildren) {
  return (
    <div
      {...{ [KEYBOARD_TAB_SCOPE_ATTR]: "true" }}
      className="structured-document-fields"
    >
      <div className="structured-document-edit-grid">{children}</div>
    </div>
  );
}

export function StructuredDocumentField(
  params: PropsWithChildren<{
    action?: ReactNode;
    inputId: string;
    label: string;
    span?: StructuredFieldSpan | undefined;
  }>,
) {
  const { action, children, inputId, label, span } = params;
  const fieldClassName = classNames(
    "structured-document-field",
    span && `structured-document-field--${span}`,
  );

  if (action === undefined) {
    return (
      <label className={fieldClassName} htmlFor={inputId}>
        {label}
        {children}
      </label>
    );
  }

  // A trailing control can't live inside the <label>: a button is a labelable
  // element, so nesting it there is invalid and its clicks would also trigger
  // the label's own focus-the-input behavior.
  return (
    <div className={fieldClassName}>
      <label htmlFor={inputId}>{label}</label>
      <div className="structured-document-field-control">
        {children}
        {action}
      </div>
    </div>
  );
}
