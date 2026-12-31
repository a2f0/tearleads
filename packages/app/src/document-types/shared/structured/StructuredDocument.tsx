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
import {
  MiniAppRow,
  MiniAppRowStack,
  MiniAppRowText,
} from "../../../components/mini-app/rows/MiniAppRow";
import {
  DocumentContext,
  useDocumentReadOnly,
} from "../../../stores/documents/DocumentsProvider";
import { useDocumentRowPlace } from "../DocumentRowPlace";
import { DocumentFind } from "../find/DocumentFind";
import { useDomDocumentFind } from "../find/useDomDocumentFind";
import "./StructuredDocument.css";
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

interface StructuredDocumentReadFieldDescriptor {
  readonly action?: ReactNode;
  readonly displayValue?: string | undefined;
  readonly fieldKey?: string | undefined;
  readonly label: string;
  readonly masked?: boolean | undefined;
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
        {leading ?? null}
        {fields}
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

function StructuredDocumentReadField(
  params: StructuredDocumentReadFieldDescriptor,
) {
  const blame = useStructuredDocumentBlameContext();
  const writerBadge = blame.active
    ? blame.resolveFieldWriter(params.fieldKey)
    : null;
  const value = params.value ?? "";
  const trimmed = value.trim();
  const displayValue =
    params.displayValue ??
    (trimmed.length > 0 ? value : STRUCTURED_DOCUMENT_EMPTY_VALUE);
  const title =
    params.title ?? (params.displayValue === undefined ? trimmed : undefined);

  return (
    <MiniAppRow density="roomy">
      <MiniAppRowStack>
        <strong>{params.label}</strong>
        <MiniAppRowText
          muted
          title={title && title.length > 0 ? title : undefined}
        >
          {params.masked ? (
            <span data-find-ignore="true">{displayValue}</span>
          ) : (
            displayValue
          )}
        </MiniAppRowText>
        {writerBadge ? (
          <span
            className="structured-document-field-writer"
            title={writerBadge.title}
          >
            {writerBadge.label}
          </span>
        ) : null}
      </MiniAppRowStack>
      {params.action ?? null}
    </MiniAppRow>
  );
}

export function StructuredDocumentReadFields(params: {
  fields: ReadonlyArray<StructuredDocumentReadFieldDescriptor>;
}) {
  return (
    <div className="structured-document-read-fields">
      {params.fields.map((field) => (
        <StructuredDocumentReadField
          key={field.label}
          action={field.action}
          displayValue={field.displayValue}
          fieldKey={field.fieldKey}
          label={field.label}
          masked={field.masked}
          title={field.title}
          value={field.value}
        />
      ))}
    </div>
  );
}

export function StructuredDocumentFields({ children }: PropsWithChildren) {
  return (
    <div
      {...{ [KEYBOARD_TAB_SCOPE_ATTR]: "true" }}
      className="structured-document-fields"
    >
      {children}
    </div>
  );
}

export function StructuredDocumentField(
  params: PropsWithChildren<{
    action?: ReactNode;
    inputId: string;
    label: string;
  }>,
) {
  const { action, children, inputId, label } = params;

  if (action === undefined) {
    return (
      <label className="structured-document-field" htmlFor={inputId}>
        {label}
        {children}
      </label>
    );
  }

  // A trailing control can't live inside the <label>: a button is a labelable
  // element, so nesting it there is invalid and its clicks would also trigger
  // the label's own focus-the-input behavior.
  return (
    <div className="structured-document-field">
      <label htmlFor={inputId}>{label}</label>
      <div className="structured-document-field-control">
        {children}
        {action}
      </div>
    </div>
  );
}
